/** Punto de venta y caja de la tienda: abrir y cerrar caja, vender, anular. El stock se mueve en `stock.ts`. */
import { and, asc, desc, eq, ilike, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { checkCustomer, PAYMENT_METHODS, SALE_CHANNELS, SALE_DOCUMENT_TYPES, saleTotal, settlePayments, type PaymentMethod } from "@/lib/pos";
import { priceLines, type PricedPromotion } from "@/lib/pricing";
import type { Db } from "../db/client";
import {
  cashMovements,
  cashSessions,
  colors,
  customers,
  documentSeries,
  documentType,
  expenses,
  orderDocumentSeries,
  posDocumentType,
  posPaymentChanges,
  posPayments,
  posReturns,
  posSaleItems,
  posSales,
  products,
  productVariants,
  quotes,
  sizes,
  users,
  warehouses,
  type PaymentSnapshot,
} from "../db/schema";
import { activePromotionsByProduct } from "./catalog";
import { listPickerVariants, type PickerVariant } from "./inventory";
import { InsufficientStockError, moveStock } from "./stock";
import { salePayload, SunatApiError, type SunatClient, type VoidResult } from "./sunat";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Conn = Db | Tx;
type Fail = { ok: false; message: string };

// ─── Series ──────────────────────────────────────────────────────────────────

type DocumentType = (typeof posDocumentType.enumValues)[number];
const SERIES_PREFIX: Record<DocumentType, string> = { nota_venta: "NV", boleta: "B", factura: "F", nota_credito_boleta: "BC", nota_credito_factura: "FC", guia_remision: "T" };
/** Las series empiezan en 05: Insaga usa 03 (Gamarra) y 04 (San Juan de Miraflores), y un comprobante no puede repetir serie y número. */
const FIRST_SERIES = 5;

/**
 * Toma el siguiente número de la serie de la tienda. Es un UPDATE dentro de la transacción de la venta: si la venta
 * falla, el número vuelve (no quedan huecos), y dos ventas a la vez se ordenan solas. La primera venta crea la serie.
 */
export async function takeNumber(tx: Tx, warehouseId: string, type: DocumentType): Promise<{ series: string; number: number }> {
  const [taken] = await tx
    .update(documentSeries)
    .set({ nextNumber: sql`${documentSeries.nextNumber} + 1`, updatedAt: new Date() })
    .where(and(eq(documentSeries.warehouseId, warehouseId), eq(documentSeries.documentType, type)))
    .returning({ series: documentSeries.series, number: sql<number>`${documentSeries.nextNumber} - 1` });
  if (taken) return taken;
  const [created] = await tx
    .insert(documentSeries)
    .values({ warehouseId, documentType: type, series: await freeSeries(tx, type, FIRST_SERIES), nextNumber: 2 })
    .onConflictDoNothing()
    .returning({ series: documentSeries.series });
  // Otra venta creó la serie al mismo tiempo: se toma el número de la que quedó.
  return created ? { series: created.series, number: 1 } : takeNumber(tx, warehouseId, type);
}

/** La primera serie libre desde `from` ("B005", "NV06"…): no repite una de las tiendas ni una de la web. */
export async function freeSeries(tx: Tx, type: DocumentType, from: number): Promise<string> {
  const [store, web] = await Promise.all([
    tx.select({ series: documentSeries.series }).from(documentSeries).where(eq(documentSeries.documentType, type)),
    tx.select({ series: orderDocumentSeries.series }).from(orderDocumentSeries).where(eq(orderDocumentSeries.documentType, type)),
  ]);
  const used = new Set([...store, ...web].map((s) => s.series));
  const prefix = SERIES_PREFIX[type];
  const code = (n: number) => `${prefix}${String(n).padStart(prefix.length === 1 ? 3 : 2, "0")}`;
  let n = from;
  while (used.has(code(n))) n++;
  return code(n);
}

// ─── Caja ────────────────────────────────────────────────────────────────────

/** Cada vendedor tiene su caja: la de una persona (o la de nadie, si se borró la cuenta) en una tienda. */
const ownedBy = (userId: string | null) => (userId ? eq(cashSessions.openedBy, userId) : isNull(cashSessions.openedBy));
const openOf = (warehouseId: string, userId: string | null) => and(eq(cashSessions.warehouseId, warehouseId), ownedBy(userId), isNull(cashSessions.closedAt));

/** La caja abierta de esa persona en esa tienda. */
export async function getOpenSession(db: Conn, warehouseId: string, userId: string | null) {
  const [session] = await db
    .select({ id: cashSessions.id, number: cashSessions.number, openingCents: cashSessions.openingCents, openedAt: cashSessions.openedAt })
    .from(cashSessions)
    .where(openOf(warehouseId, userId))
    .limit(1);
  return session ?? null;
}

/** Todas las cajas abiertas (para el admin y para elegir de qué caja sale una devolución), con la tienda y quién la abrió. */
export async function listOpenSessions(db: Conn, warehouseId?: string) {
  return db
    .select({
      id: cashSessions.id,
      number: cashSessions.number,
      warehouseId: cashSessions.warehouseId,
      warehouseName: warehouses.name,
      openedBy: cashSessions.openedBy,
      openedByName: users.name,
      openedAt: cashSessions.openedAt,
    })
    .from(cashSessions)
    .innerJoin(warehouses, eq(warehouses.id, cashSessions.warehouseId))
    .leftJoin(users, eq(users.id, cashSessions.openedBy))
    .where(and(isNull(cashSessions.closedAt), warehouseId ? eq(cashSessions.warehouseId, warehouseId) : undefined))
    .orderBy(asc(cashSessions.openedAt));
}

export async function openCashSession(db: Db, input: { warehouseId: string; openingCents: number; userId: string | null }): Promise<{ ok: true; number: number } | Fail> {
  if (!Number.isInteger(input.openingCents) || input.openingCents < 0) return { ok: false, message: "El monto inicial no es válido." };
  const [warehouse] = await db.select({ isActive: warehouses.isActive }).from(warehouses).where(eq(warehouses.id, input.warehouseId));
  if (!warehouse?.isActive) return { ok: false, message: "Esa tienda no existe o está desactivada." };
  const [created] = await db
    .insert(cashSessions)
    .values({ warehouseId: input.warehouseId, openingCents: input.openingCents, openedBy: input.userId })
    .onConflictDoNothing()
    .returning({ number: cashSessions.number });
  return created ? { ok: true, number: created.number } : { ok: false, message: "Ya tienes una caja abierta en esta tienda." };
}

export const cashMovementSchema = z.object({
  type: z.enum(["ingreso", "egreso"]),
  amountCents: z.number().int().positive("El monto debe ser mayor que S/ 0"),
  note: z.string().trim().min(3, "Escribe el motivo").max(200),
});

export async function addCashMovement(db: Db, sessionId: string, input: z.infer<typeof cashMovementSchema>, userId: string | null): Promise<{ ok: true } | Fail> {
  return db.transaction(async (tx) => {
    const [session] = await tx.select({ closedAt: cashSessions.closedAt }).from(cashSessions).where(eq(cashSessions.id, sessionId)).for("share");
    if (!session || session.closedAt) return { ok: false as const, message: "La caja ya está cerrada." };
    await tx.insert(cashMovements).values({ sessionId, ...input, userId });
    return { ok: true as const };
  });
}

/** Totales de la caja: ventas por medio de pago, devoluciones, gastos, ingresos, egresos y el efectivo que debería haber. */
export async function getSessionTotals(db: Conn, sessionId: string) {
  const [byMethod, [sales], movements, refunds, [spent]] = await Promise.all([
    db
      .select({ method: posPayments.method, cents: sql<number>`coalesce(sum(${posPayments.amountCents}), 0)::int` })
      .from(posPayments)
      .innerJoin(posSales, eq(posSales.id, posPayments.saleId))
      .where(and(eq(posSales.cashSessionId, sessionId), eq(posSales.status, "pagada")))
      .groupBy(posPayments.method),
    db
      .select({
        count: sql<number>`count(*) filter (where ${posSales.status} = 'pagada')::int`,
        voided: sql<number>`count(*) filter (where ${posSales.status} = 'anulada')::int`,
        totalCents: sql<number>`coalesce(sum(${posSales.totalCents}) filter (where ${posSales.status} = 'pagada'), 0)::int`,
      })
      .from(posSales)
      .where(eq(posSales.cashSessionId, sessionId)),
    db
      .select({ type: cashMovements.type, cents: sql<number>`coalesce(sum(${cashMovements.amountCents}), 0)::int` })
      .from(cashMovements)
      .where(eq(cashMovements.sessionId, sessionId))
      .groupBy(cashMovements.type),
    // Devoluciones pagadas desde esta caja (de ventas de esta caja o de otras).
    db
      .select({ method: posReturns.refundMethod, cents: sql<number>`coalesce(sum(${posReturns.refundCents}), 0)::int`, count: sql<number>`count(*)::int` })
      .from(posReturns)
      .where(eq(posReturns.cashSessionId, sessionId))
      .groupBy(posReturns.refundMethod),
    // Gastos pagados con el efectivo de esta caja (los anulados no cuentan).
    db
      .select({ cents: sql<number>`coalesce(sum(${expenses.amountCents}), 0)::int`, count: sql<number>`count(*)::int` })
      .from(expenses)
      .where(and(eq(expenses.cashSessionId, sessionId), isNull(expenses.voidedAt))),
  ]);
  const perMethod = (rows: { method: PaymentMethod; cents: number }[]) =>
    Object.fromEntries(PAYMENT_METHODS.map((m) => [m, rows.find((r) => r.method === m)?.cents ?? 0])) as Record<PaymentMethod, number>;
  const methods = perMethod(byMethod);
  const refundsByMethod = perMethod(refunds);
  const ingresosCents = movements.find((m) => m.type === "ingreso")?.cents ?? 0;
  const egresosCents = movements.find((m) => m.type === "egreso")?.cents ?? 0;
  return {
    salesCount: sales.count,
    voidedCount: sales.voided,
    salesCents: sales.totalCents,
    methods,
    refundsCount: refunds.reduce((s, r) => s + r.count, 0),
    refundsCents: refunds.reduce((s, r) => s + r.cents, 0),
    refundsByMethod,
    ingresosCents,
    egresosCents,
    expensesCount: spent.count,
    expensesCents: spent.cents,
  };
}

/**
 * Efectivo que debería haber: lo inicial + lo cobrado en efectivo (sin el vuelto) − lo devuelto en efectivo − los
 * gastos pagados de la caja + ingresos − egresos.
 */
export const expectedCash = (openingCents: number, totals: Awaited<ReturnType<typeof getSessionTotals>>) =>
  openingCents + totals.methods.efectivo - totals.refundsByMethod.efectivo - totals.expensesCents + totals.ingresosCents - totals.egresosCents;

export async function closeCashSession(db: Db, input: { sessionId: string; countedCashCents: number; note: string | null; userId: string | null }): Promise<{ ok: true; expectedCashCents: number } | Fail> {
  if (!Number.isInteger(input.countedCashCents) || input.countedCashCents < 0) return { ok: false, message: "El efectivo contado no es válido." };
  return db.transaction(async (tx) => {
    // FOR UPDATE: espera a las ventas en curso (toman la caja con FOR SHARE) y no deja vender durante el cierre.
    const [session] = await tx.select().from(cashSessions).where(eq(cashSessions.id, input.sessionId)).for("update");
    if (!session) return { ok: false as const, message: "La caja no existe." };
    if (session.closedAt) return { ok: false as const, message: "La caja ya está cerrada." };
    const expectedCashCents = expectedCash(session.openingCents, await getSessionTotals(tx, session.id));
    await tx
      .update(cashSessions)
      .set({ expectedCashCents, countedCashCents: input.countedCashCents, closingNote: input.note?.trim() || null, closedBy: input.userId, closedAt: new Date() })
      .where(eq(cashSessions.id, session.id));
    return { ok: true as const, expectedCashCents };
  });
}

const openedBy = alias(users, "opened_by");
const closedBy = alias(users, "closed_by");

export async function getCashSession(db: Db, number: number) {
  const [session] = await db
    .select({
      id: cashSessions.id,
      number: cashSessions.number,
      warehouseId: cashSessions.warehouseId,
      warehouseName: warehouses.name,
      warehouseAddress: warehouses.address,
      openingCents: cashSessions.openingCents,
      openedAt: cashSessions.openedAt,
      openedBy: cashSessions.openedBy,
      openedByName: openedBy.name,
      closedAt: cashSessions.closedAt,
      closedByName: closedBy.name,
      expectedCashCents: cashSessions.expectedCashCents,
      countedCashCents: cashSessions.countedCashCents,
      closingNote: cashSessions.closingNote,
    })
    .from(cashSessions)
    .innerJoin(warehouses, eq(warehouses.id, cashSessions.warehouseId))
    .leftJoin(openedBy, eq(openedBy.id, cashSessions.openedBy))
    .leftJoin(closedBy, eq(closedBy.id, cashSessions.closedBy))
    .where(eq(cashSessions.number, number))
    .limit(1);
  if (!session) return null;
  const [totals, movements, sessionExpenses] = await Promise.all([
    getSessionTotals(db, session.id),
    db
      .select({ id: cashMovements.id, type: cashMovements.type, amountCents: cashMovements.amountCents, note: cashMovements.note, createdAt: cashMovements.createdAt, userName: users.name })
      .from(cashMovements)
      .leftJoin(users, eq(users.id, cashMovements.userId))
      .where(eq(cashMovements.sessionId, session.id))
      .orderBy(asc(cashMovements.createdAt)),
    db
      .select({
        id: expenses.id,
        number: expenses.number,
        category: expenses.category,
        description: expenses.description,
        supplierName: expenses.supplierName,
        amountCents: expenses.amountCents,
        createdAt: expenses.createdAt,
        voidedAt: expenses.voidedAt,
        userId: expenses.userId,
        userName: users.name,
      })
      .from(expenses)
      .leftJoin(users, eq(users.id, expenses.userId))
      .where(eq(expenses.cashSessionId, session.id))
      .orderBy(asc(expenses.createdAt)),
  ]);
  return { ...session, totals, movements, expenses: sessionExpenses, expectedNowCents: expectedCash(session.openingCents, totals) };
}

export const CASH_SESSIONS_PAGE_SIZE = 30;

/** Historial de cajas; con `userId`, solo las de esa persona (lo que ve un vendedor). */
export async function listCashSessions(db: Db, { page = 1, userId }: { page?: number; userId?: string } = {}) {
  const SESSION_ID = sql.raw(`"cash_sessions"."id"`);
  const where = userId ? eq(cashSessions.openedBy, userId) : undefined;
  const [rows, [{ total }]] = await Promise.all([
    db
      .select({
        number: cashSessions.number,
        warehouseName: warehouses.name,
        openedAt: cashSessions.openedAt,
        closedAt: cashSessions.closedAt,
        openedByName: openedBy.name,
        expectedCashCents: cashSessions.expectedCashCents,
        countedCashCents: cashSessions.countedCashCents,
        salesCents: sql<number>`(select coalesce(sum(s.total_cents), 0)::int from ${posSales} s where s.cash_session_id = ${SESSION_ID} and s.status = 'pagada')`,
        salesCount: sql<number>`(select count(*)::int from ${posSales} s where s.cash_session_id = ${SESSION_ID} and s.status = 'pagada')`,
      })
      .from(cashSessions)
      .innerJoin(warehouses, eq(warehouses.id, cashSessions.warehouseId))
      .leftJoin(openedBy, eq(openedBy.id, cashSessions.openedBy))
      .where(where)
      .orderBy(desc(cashSessions.number))
      .limit(CASH_SESSIONS_PAGE_SIZE)
      .offset((page - 1) * CASH_SESSIONS_PAGE_SIZE),
    db.select({ total: sql<number>`count(*)::int` }).from(cashSessions).where(where),
  ]);
  return { rows, total, page, pageCount: Math.max(1, Math.ceil(total / CASH_SESSIONS_PAGE_SIZE)) };
}

// ─── Catálogo del POS ────────────────────────────────────────────────────────

export type PosVariant = Omit<PickerVariant, "costCents"> & { stock: number; promotion: PricedPromotion | null };

/** Todas las prendas (también las que no están publicadas en la web) con su stock en la tienda y su promo vigente. */
export async function listPosVariants(db: Db, warehouseId: string): Promise<PosVariant[]> {
  const variants = await listPickerVariants(db);
  const promotions = await activePromotionsByProduct(db, [...new Set(variants.map((v) => v.productId))], new Date());
  // El costo no viaja a la pantalla del vendedor.
  return variants.map(({ costCents: _cost, ...v }) => ({ ...v, stock: v.levels[warehouseId] ?? 0, promotion: promotions.get(v.productId) ?? null }));
}

// ─── Venta ───────────────────────────────────────────────────────────────────

export const saleInputSchema = z.object({
  warehouseId: z.uuid(),
  documentType: z.enum(SALE_DOCUMENT_TYPES),
  customer: z
    .object({
      documentType: z.enum(documentType.enumValues).nullable(),
      documentNumber: z.string().trim().max(20).nullable(),
      name: z.string().trim().max(200).nullable(),
      address: z.string().trim().max(200).nullable().optional(),
    })
    .nullable(),
  /** Opcional: si viene, se le manda el comprobante (la boleta o factura, cuando SUNAT la acepta). */
  customerEmail: z
    .string()
    .trim()
    .toLowerCase()
    .max(120)
    .nullish()
    .transform((v) => v || null)
    .pipe(z.email("Revisa el correo del cliente").nullable()),
  lines: z
    .array(z.object({ variantId: z.uuid(), quantity: z.number().int().positive().max(999) }))
    .min(1, "Agrega al menos una prenda.")
    .max(200),
  /** Promos "N x S/" de la web. Apagadas, se cobra el precio regular (y el descuento, si hay, lo pone la caja). */
  applyPromotions: z.boolean().default(true),
  manualDiscountCents: z.number().int().min(0),
  shippingCents: z.number().int().min(0),
  payments: z
    .array(
      z.object({
        method: z.enum(PAYMENT_METHODS),
        amountCents: z.number().int().positive(),
        receivedCents: z.number().int().positive().nullable(),
        reference: z.string().trim().max(60).nullable(),
      }),
    )
    .min(1, "Falta el pago.")
    .max(5),
  note: z.string().trim().max(300).nullable(),
  /** Cotización que se está vendiendo: queda como vendida y enlazada a la venta. */
  quoteId: z.uuid().nullish(),
  /** Tienda o virtual (la acción solo deja "virtual" a quien tiene el perfil «Tienda y web» o es admin). */
  channel: z.enum(SALE_CHANNELS).default("tienda"),
});
export type SaleInput = z.input<typeof saleInputSchema>;

export type RegisterSaleResult =
  | { ok: true; saleId: string; series: string; number: number; totalCents: number; changeCents: number; productSlugs: string[]; soldOut: boolean }
  | (Fail & { variantId?: string });

/**
 * Cobra una venta. El precio y las promos los recalcula el servidor (los mismos de la web), y en una sola transacción:
 * toma la caja abierta (FOR SHARE: no se puede cerrar a mitad de una venta), el número de la serie, guarda la venta
 * y descuenta el stock de la tienda. Si una prenda no alcanza, no se vende nada ni se gasta un número.
 */
export async function registerSale(db: Db, input: SaleInput, sellerId: string | null): Promise<RegisterSaleResult> {
  const quantities = new Map<string, number>();
  for (const l of input.lines) quantities.set(l.variantId, (quantities.get(l.variantId) ?? 0) + l.quantity);
  const variantIds = [...quantities.keys()];
  const rows = await db
    .select({
      id: productVariants.id,
      sku: productVariants.sku,
      priceCents: productVariants.priceCents,
      productId: products.id,
      productSlug: products.slug,
      productName: products.name,
      colorName: colors.name,
      sizeLabel: sizes.label,
    })
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .innerJoin(colors, eq(colors.id, productVariants.colorId))
    .innerJoin(sizes, eq(sizes.id, productVariants.sizeId))
    .where(inArray(productVariants.id, variantIds));
  if (rows.length !== variantIds.length) return { ok: false, message: "Una de las prendas ya no existe. Recarga la página." };
  const byId = new Map(rows.map((r) => [r.id, r]));
  const promotions = input.applyPromotions === false ? new Map<string, PricedPromotion>() : await activePromotionsByProduct(db, [...new Set(rows.map((r) => r.productId))], new Date());
  const pricing = priceLines(
    variantIds.map((id) => ({ variantId: id, quantity: quantities.get(id)!, unitPriceCents: byId.get(id)!.priceCents, promotion: promotions.get(byId.get(id)!.productId) ?? null })),
  );
  const total = saleTotal({ itemsTotalCents: pricing.totalCents, manualDiscountCents: input.manualDiscountCents, shippingCents: input.shippingCents });
  if (!total.ok) return total;
  const settled = settlePayments(total.totalCents, input.payments);
  if (!settled.ok) return settled;
  const customer = input.customer?.documentNumber || input.customer?.name ? input.customer : null;
  const customerProblem = checkCustomer(input.documentType, total.totalCents, customer);
  if (customerProblem) return { ok: false, message: customerProblem };

  const [warehouse] = await db.select({ name: warehouses.name, sellsOnline: warehouses.sellsOnline }).from(warehouses).where(eq(warehouses.id, input.warehouseId));
  if (!warehouse) return { ok: false, message: "Esa tienda no existe." };

  try {
    return await db.transaction(async (tx) => {
      // La venta entra en la caja de quien vende.
      const [session] = await tx.select({ id: cashSessions.id }).from(cashSessions).where(openOf(input.warehouseId, sellerId)).for("share");
      if (!session) return { ok: false as const, message: "Tu caja en esta tienda está cerrada. Ábrela para vender." };
      if (input.quoteId) {
        // FOR UPDATE: la misma cotización no se vende dos veces.
        const [quote] = await tx.select({ status: quotes.status }).from(quotes).where(eq(quotes.id, input.quoteId)).for("update");
        if (quote?.status !== "vigente") return { ok: false as const, message: "Esa cotización ya se vendió o se anuló." };
      }

      const { series, number } = await takeNumber(tx, input.warehouseId, input.documentType);
      const [sale] = await tx
        .insert(posSales)
        .values({
          documentType: input.documentType,
          series,
          number,
          warehouseId: input.warehouseId,
          cashSessionId: session.id,
          sellerId,
          customerDocumentType: customer?.documentNumber ? customer.documentType : null,
          customerDocumentNumber: customer?.documentNumber || null,
          customerName: customer?.name || null,
          customerAddress: customer?.address || null,
          customerEmail: input.customerEmail ?? null,
          // Boleta y factura salen a SUNAT después de guardar la venta (sendToSunat): hasta la respuesta, pendiente.
          sunatStatus: input.documentType === "nota_venta" ? null : "pendiente",
          subtotalCents: pricing.subtotalCents,
          promoDiscountCents: pricing.discountCents,
          manualDiscountCents: input.manualDiscountCents,
          shippingCents: input.shippingCents,
          totalCents: total.totalCents,
          changeCents: settled.changeCents,
          note: input.note?.trim() || null,
          channel: input.channel ?? "tienda",
        })
        .returning({ id: posSales.id });
      if (input.quoteId) await tx.update(quotes).set({ status: "vendida", posSaleId: sale.id, updatedAt: new Date() }).where(eq(quotes.id, input.quoteId));
      await tx.insert(posSaleItems).values(
        pricing.lines.map((line) => {
          const v = byId.get(line.variantId)!;
          const promotion = promotions.get(v.productId);
          return {
            saleId: sale.id,
            variantId: v.id,
            productId: v.productId,
            sku: v.sku,
            productName: v.productName,
            colorName: v.colorName,
            sizeLabel: v.sizeLabel,
            unitPriceCents: v.priceCents,
            quantity: quantities.get(v.id)!,
            discountCents: line.discountCents,
            totalCents: line.totalCents,
            promotionName: line.discountCents > 0 && promotion ? promotion.name : null,
          };
        }),
      );
      await tx.insert(posPayments).values(
        input.payments.map((p) => ({
          saleId: sale.id,
          method: p.method,
          amountCents: p.amountCents,
          receivedCents: p.method === "efectivo" ? (p.receivedCents ?? p.amountCents) : null,
          reference: p.reference?.trim() || null,
        })),
      );
      const balances = await moveStock(
        tx,
        variantIds.map((id) => ({ variantId: id, warehouseId: input.warehouseId, quantity: -quantities.get(id)! })),
        { type: "venta_tienda", posSaleId: sale.id, userId: sellerId },
      );
      return {
        ok: true as const,
        saleId: sale.id,
        series,
        number,
        totalCents: total.totalCents,
        changeCents: settled.changeCents,
        // Si vende del stock de la web, la tienda online tiene que mostrar lo que queda (como un pedido web).
        productSlugs: warehouse.sellsOnline ? [...new Set(rows.map((r) => r.productSlug))] : [],
        soldOut: warehouse.sellsOnline && balances.some((b) => b.quantity === 0),
      };
    });
  } catch (error) {
    if (!(error instanceof InsufficientStockError)) throw error;
    const sku = byId.get(error.variantId)?.sku ?? "una prenda";
    return { ok: false, message: `No hay stock de ${sku} en ${warehouse.name}. Revisa el inventario.`, variantId: error.variantId };
  }
}

export type SunatSendResult = { status: "pendiente" | "aceptado" | "rechazado"; message: string | null };

/**
 * Manda a SUNAT la boleta o factura de una venta ya guardada (y la reintenta si quedó pendiente). La venta no depende
 * de SUNAT: si la API no responde, queda pendiente con el motivo y se reintenta desde la venta. Va con
 * `Idempotency-Key` = id de la venta, así un reintento nunca saca un segundo comprobante.
 */
export async function sendToSunat(db: Db, saleId: string, client: SunatClient | null): Promise<SunatSendResult> {
  const sale = await getPosSale(db, saleId);
  const documentType = sale?.documentType;
  if (!sale?.sunatStatus || (documentType !== "boleta" && documentType !== "factura")) throw new Error("Esa venta no lleva boleta ni factura");
  if (sale.sunatStatus === "aceptado" || sale.status === "anulada") return { status: sale.sunatStatus, message: sale.sunatMessage };
  const sent = await emitDocument(client, salePayload({ ...sale, documentType }), sale.id, `${sale.series}-${sale.number}`);
  await db.update(posSales).set(sent.fields).where(eq(posSales.id, sale.id));
  return { status: sent.status, message: sent.message };
}

/**
 * Emite un comprobante y devuelve lo que se guarda: las columnas `sunat*` se llaman igual en la venta y en la
 * devolución. Si la API responde con un error (datos que SUNAT no acepta), queda el motivo; si no responde, queda
 * pendiente para reintentar.
 */
export async function emitDocument(client: SunatClient | null, payload: Record<string, unknown>, idempotencyKey: string, label: string) {
  if (!client) {
    const message = "Falta conectar la API de SUNAT (MATHYU_SUNAT_API_KEY): el comprobante queda pendiente.";
    return { status: "pendiente" as const, message, fields: { sunatMessage: message } };
  }
  try {
    const result = await client.emit(payload, idempotencyKey);
    return {
      status: result.status,
      message: result.message,
      fields: {
        sunatStatus: result.status,
        sunatCode: result.code,
        sunatMessage: result.message,
        sunatHash: result.hash,
        sunatTicketUrl: result.ticketUrl,
        sunatPdfUrl: result.pdfUrl,
        sunatXmlUrl: result.xmlUrl,
        sunatCdrUrl: result.cdrUrl,
        sunatSentAt: new Date(),
      },
    };
  } catch (error) {
    const message = error instanceof SunatApiError ? error.message : "No hubo respuesta de SUNAT: se puede reintentar.";
    if (!(error instanceof SunatApiError)) console.warn("[sunat] sin respuesta al emitir", label, error instanceof Error ? error.message : error);
    return { status: "pendiente" as const, message, fields: { sunatMessage: message, sunatSentAt: new Date() } };
  }
}

/**
 * Reintenta las boletas y facturas que quedaron pendientes (SUNAT o la API no respondieron), de la más antigua a la
 * más nueva. Lo corren el POS después de cada venta y el cron diario: SUNAT da unos días para recibirlas.
 */
export async function retryPendingSunat(db: Db, client: SunatClient | null, { limit = 20, skip }: { limit?: number; skip?: string } = {}) {
  if (!client) return { checked: 0, accepted: 0 };
  const pending = await db
    .select({ id: posSales.id })
    .from(posSales)
    .where(and(eq(posSales.sunatStatus, "pendiente"), eq(posSales.status, "pagada"), skip ? ne(posSales.id, skip) : undefined))
    .orderBy(asc(posSales.createdAt))
    .limit(limit);
  let accepted = 0;
  for (const { id } of pending) if ((await sendToSunat(db, id, client)).status === "aceptado") accepted++;
  return { checked: pending.length, accepted };
}

/** Lo que se guarda de una baja en la venta (sin `ref` se conserva el resumen anterior). */
const voidFields = (baja: VoidResult) => ({
  sunatVoidStatus: baja.status,
  sunatVoidCode: baja.code ?? null,
  sunatVoidMessage: baja.message,
  ...(baja.ref ? { sunatVoidRef: baja.ref } : {}),
});

/** La API responde así cuando el comprobante ya quedó de baja (una baja anterior que SUNAT aceptó después). */
const ALREADY_VOIDED = /ya fue (anulad|dada de baja)/i;

const rejectedVoid = (baja: VoidResult) =>
  `SUNAT rechazó la baja${baja.code ? ` (código ${baja.code})` : ""}${baja.message ? `: ${baja.message}` : ""}. El comprobante sigue vigente en SUNAT.`;

type VoidTarget = { documentType: string; series: string; number: number };

const voidableDocument = (sale: VoidTarget) => (sale.documentType === "boleta" ? "boleta" : sale.documentType === "factura" ? "factura" : null);

/**
 * Si el comprobante ya está de baja en SUNAT, la baja aceptada; si sigue vigente, null. Solo consulta su estado: no
 * manda nada. Pasa cuando una baja que SUNAT rechazó la vuelve a mandar la API en otro resumen y ese sí se acepta.
 */
async function voidedInSunat(client: SunatClient, sale: VoidTarget): Promise<VoidResult | null> {
  const documento = voidableDocument(sale);
  if (!documento || !client.documentVoid) return null;
  return client.documentVoid({ documento, serie: sale.series, numero: sale.number });
}

/** Pide la baja de una boleta o factura aceptada. Un error de la API (400, 5xx) o de red no es una baja. */
async function requestVoid(client: SunatClient, sale: VoidTarget, reason: string): Promise<{ ok: true; baja: VoidResult } | Fail> {
  const documento = voidableDocument(sale);
  if (!documento) return { ok: false, message: "Solo una boleta o una factura se da de baja en SUNAT." };
  try {
    return { ok: true, baja: await client.voidDocument({ documento, serie: sale.series, numero: sale.number, motivo: reason.slice(0, 100) }) };
  } catch (error) {
    if (error instanceof SunatApiError && ALREADY_VOIDED.test(error.message)) return { ok: true, baja: { status: "ACEPTADO", message: error.message, code: null, ref: null } };
    return { ok: false, message: error instanceof SunatApiError ? `SUNAT no aceptó la baja: ${error.message}` : "No hubo respuesta de SUNAT para la baja: inténtalo de nuevo." };
  }
}

/**
 * Anula una venta de la caja abierta: el stock vuelve a la tienda y sale de los totales de la caja. Si su boleta o
 * factura ya fue aceptada, primero se le pide la baja a SUNAT. Si la API no responde o SUNAT rechaza la baja, no se
 * anula nada (el comprobante sigue vigente) y la venta guarda el motivo. Si la baja queda PENDIENTE (SUNAT procesa
 * los resúmenes por ticket), la venta se anula y `refreshPendingVoids` la vuelve a consultar.
 */
export async function voidSale(db: Db, input: { saleId: string; reason: string; userId: string | null }, client: SunatClient | null = null): Promise<{ ok: true; productSlugs: string[] } | Fail> {
  const reason = input.reason.trim();
  if (reason.length < 3) return { ok: false, message: "Escribe por qué se anula." };
  const [current] = await db
    .select({ sale: posSales, sessionClosedAt: cashSessions.closedAt })
    .from(posSales)
    .innerJoin(cashSessions, eq(cashSessions.id, posSales.cashSessionId))
    .where(eq(posSales.id, input.saleId))
    .limit(1);
  if (!current) return { ok: false, message: "La venta no existe." };
  if (current.sale.status === "anulada") return { ok: false, message: "La venta ya está anulada." };
  // Antes de pedir la baja: si la venta no se puede anular, SUNAT no debe darla de baja.
  if (current.sessionClosedAt) return { ok: false, message: "La caja de esa venta ya se cerró: el cambio o la devolución se registra como una venta nueva o una salida de caja." };
  // Con devoluciones, anular devolvería esas prendas dos veces al stock: se devuelve lo que falta.
  const [{ returns }] = await db.select({ returns: sql<number>`count(*)::int` }).from(posReturns).where(eq(posReturns.saleId, input.saleId));
  if (returns > 0) return { ok: false, message: "Esta venta ya tiene devoluciones: en vez de anularla, devuelve las prendas que faltan." };
  const doc = current.sale;
  if (doc.documentType === "boleta" || doc.documentType === "factura") {
    if (doc.sunatStatus === "pendiente") return { ok: false, message: "El comprobante todavía no tiene respuesta de SUNAT: reintenta el envío antes de anular." };
    if (doc.sunatStatus === "aceptado") {
      if (!client) return { ok: false, message: "Falta conectar la API de SUNAT para dar de baja el comprobante." };
      // Si ya está de baja en SUNAT no se pide otra (sin respuesta a la consulta, se pide como siempre).
      const already = await voidedInSunat(client, doc).catch(() => null);
      const sent = already ? { ok: true as const, baja: already } : await requestVoid(client, doc, reason);
      if (!sent.ok) return sent;
      await db.update(posSales).set(voidFields(sent.baja)).where(eq(posSales.id, doc.id));
      // Rechazada: el comprobante sigue vigente, así que la venta tampoco se anula (se puede volver a intentar).
      if (sent.baja.status === "RECHAZADO") return { ok: false, message: `${rejectedVoid(sent.baja)} La venta no se anuló.` };
    }
  }
  return db.transaction(async (tx) => {
    const [sale] = await tx.select().from(posSales).where(eq(posSales.id, input.saleId)).for("update");
    if (!sale) return { ok: false as const, message: "La venta no existe." };
    if (sale.status === "anulada") return { ok: false as const, message: "La venta ya está anulada." };
    const [session] = await tx.select({ closedAt: cashSessions.closedAt }).from(cashSessions).where(eq(cashSessions.id, sale.cashSessionId)).for("share");
    if (session?.closedAt) return { ok: false as const, message: "La caja de esa venta ya se cerró: el cambio o la devolución se registra como una venta nueva o una salida de caja." };

    const items = await tx.select({ variantId: posSaleItems.variantId, quantity: posSaleItems.quantity }).from(posSaleItems).where(eq(posSaleItems.saleId, sale.id));
    const back = items.filter((i): i is { variantId: string; quantity: number } => !!i.variantId);
    await moveStock(
      tx,
      back.map((i) => ({ variantId: i.variantId, warehouseId: sale.warehouseId, quantity: i.quantity })),
      { type: "anulacion_tienda", posSaleId: sale.id, userId: input.userId, note: reason },
    );
    await tx.update(posSales).set({ status: "anulada", voidedAt: new Date(), voidedBy: input.userId, voidReason: reason }).where(eq(posSales.id, sale.id));

    const [warehouse] = await tx.select({ sellsOnline: warehouses.sellsOnline }).from(warehouses).where(eq(warehouses.id, sale.warehouseId));
    const slugs =
      warehouse?.sellsOnline && back.length
        ? await tx
            .selectDistinct({ slug: products.slug })
            .from(productVariants)
            .innerJoin(products, eq(products.id, productVariants.productId))
            .where(inArray(productVariants.id, back.map((i) => i.variantId)))
        : [];
    return { ok: true as const, productSlugs: slugs.map((s) => s.slug) };
  });
}

/**
 * La baja de una venta ya anulada que no quedó aceptada. Primero se mira el comprobante: si ya está de baja en SUNAT,
 * queda aceptada sin mandar nada. Si no, y está PENDIENTE con su resumen, se consulta el resumen (no se manda otra);
 * si SUNAT la rechazó (o se perdió el resumen), se vuelve a pedir con el mismo motivo.
 */
export async function retrySaleVoid(db: Db, saleId: string, client: SunatClient | null): Promise<{ ok: true; status: string; message: string | null } | Fail> {
  const [sale] = await db.select().from(posSales).where(eq(posSales.id, saleId)).limit(1);
  if (!sale || sale.status !== "anulada" || sale.sunatStatus !== "aceptado" || (sale.documentType !== "boleta" && sale.documentType !== "factura")) {
    return { ok: false, message: "Esta venta no tiene una baja que reintentar en SUNAT." };
  }
  if (sale.sunatVoidStatus === "ACEPTADO") return { ok: true, status: "ACEPTADO", message: sale.sunatVoidMessage };
  if (!client) return { ok: false, message: "Falta conectar la API de SUNAT para dar de baja el comprobante." };
  let baja: VoidResult;
  const already = await voidedInSunat(client, sale).catch(() => null);
  if (already) {
    baja = already;
  } else if (sale.sunatVoidStatus === "PENDIENTE" && sale.sunatVoidRef && client.voidStatus) {
    try {
      baja = await client.voidStatus(sale.sunatVoidRef);
    } catch (error) {
      return { ok: false, message: error instanceof SunatApiError ? error.message : "No hubo respuesta de SUNAT: inténtalo de nuevo." };
    }
  } else {
    const sent = await requestVoid(client, sale, sale.voidReason ?? "ANULACIÓN DE OPERACIÓN");
    if (!sent.ok) return sent;
    baja = sent.baja;
  }
  await db.update(posSales).set(voidFields(baja)).where(eq(posSales.id, sale.id));
  return { ok: true, status: baja.status, message: baja.status === "RECHAZADO" ? rejectedVoid(baja) : baja.message };
}

/**
 * Las bajas de ventas anuladas que no quedaron aceptadas (PENDIENTE o RECHAZADO): las corre el cron de SUNAT y solo
 * consulta, nunca pide una baja. Primero el comprobante: si ya está de baja en SUNAT, la baja queda aceptada (aunque
 * haya ido en otro resumen, como cuando la API vuelve a mandar una rechazada). Si sigue vigente y la baja está
 * PENDIENTE con su resumen, se consulta el resumen. Una rechazada con el comprobante vigente se queda así: se vuelve a
 * pedir desde la venta.
 */
export async function refreshPendingVoids(db: Db, client: SunatClient | null, { limit = 20 }: { limit?: number } = {}) {
  if (!client || (!client.documentVoid && !client.voidStatus)) return { checked: 0, resolved: 0 };
  const pending = await db
    .select({ id: posSales.id, documentType: posSales.documentType, series: posSales.series, number: posSales.number, voidStatus: posSales.sunatVoidStatus, ref: posSales.sunatVoidRef })
    .from(posSales)
    .where(
      and(
        eq(posSales.status, "anulada"),
        eq(posSales.sunatStatus, "aceptado"),
        inArray(posSales.documentType, ["boleta", "factura"]),
        inArray(posSales.sunatVoidStatus, ["PENDIENTE", "RECHAZADO"]),
      ),
    )
    // Las pendientes primero y después las más recientes: una rechazada vieja no deja sin consultar a las nuevas.
    .orderBy(sql`${posSales.sunatVoidStatus} = 'PENDIENTE' desc`, desc(posSales.voidedAt))
    .limit(limit);
  let resolved = 0;
  for (const sale of pending) {
    try {
      let baja = await voidedInSunat(client, sale);
      if (!baja && sale.voidStatus === "PENDIENTE" && sale.ref && client.voidStatus) baja = await client.voidStatus(sale.ref);
      if (!baja) continue;
      await db.update(posSales).set(voidFields(baja)).where(eq(posSales.id, sale.id));
      if (baja.status !== "PENDIENTE" && baja.status !== sale.voidStatus) resolved++;
    } catch (error) {
      console.warn("[sunat] no se pudo consultar la baja", `${sale.series}-${sale.number}`, error instanceof Error ? error.message : error);
    }
  }
  return { checked: pending.length, resolved };
}

// ─── Cambiar el medio de pago ────────────────────────────────────────────────

export const paymentChangeSchema = z.object({
  payments: saleInputSchema.shape.payments,
  reason: z.string().trim().max(200).nullable(),
});
export type PaymentChangeInput = z.input<typeof paymentChangeSchema>;

const snapshot = (p: { method: PaymentMethod; amountCents: number; receivedCents: number | null; reference: string | null }): PaymentSnapshot => ({
  method: p.method,
  amountCents: p.amountCents,
  // Lo recibido solo en efectivo (para el vuelto); la referencia (N° de operación) solo en los demás medios.
  receivedCents: p.method === "efectivo" ? p.receivedCents : null,
  reference: p.method === "efectivo" ? null : p.reference?.trim() || null,
});
const paymentKey = (rows: PaymentSnapshot[]) =>
  rows
    .map((p) => `${p.method}:${p.amountCents}:${p.receivedCents ?? ""}:${p.reference ?? ""}`)
    .sort()
    .join("|");
const cashOf = (rows: { method: PaymentMethod; amountCents: number }[]) => rows.reduce((s, p) => s + (p.method === "efectivo" ? p.amountCents : 0), 0);

/**
 * Cambia el medio de pago de una venta cobrada sin anularla (pedido de TWENTY, 19/12/2026). La boleta o factura no
 * cambia: lo que va a SUNAT no lleva el medio de pago. Cambian la caja, el reporte de caja y Reportes, que suman los
 * pagos. Los pagos nuevos suman exacto el total, como al cobrar. Con la caja ya cerrada su arqueo contó el efectivo:
 * se puede pasar entre Yape, Plin, tarjeta y transferencia, pero no mover efectivo. Queda en `pos_payment_changes`.
 */
export async function changeSalePayments(db: Db, input: { saleId: string; userId: string | null } & PaymentChangeInput): Promise<{ ok: true } | Fail> {
  const parsed = paymentChangeSchema.safeParse({ payments: input.payments, reason: input.reason });
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0].message };
  const after = parsed.data.payments.map(snapshot);
  return db.transaction(async (tx) => {
    const [sale] = await tx.select().from(posSales).where(eq(posSales.id, input.saleId)).for("update");
    if (!sale) return { ok: false as const, message: "La venta no existe." };
    if (sale.status !== "pagada") return { ok: false as const, message: "La venta está anulada: su pago ya no cuenta en la caja." };
    const settled = settlePayments(sale.totalCents, after);
    if (!settled.ok) return settled;
    const before = (await tx.select().from(posPayments).where(eq(posPayments.saleId, sale.id))).map(snapshot);
    if (paymentKey(before) === paymentKey(after)) return { ok: false as const, message: "El pago quedó igual: no hay nada que cambiar." };
    // FOR SHARE, como una venta: la caja no se cierra a mitad del cambio.
    const [session] = await tx.select({ number: cashSessions.number, closedAt: cashSessions.closedAt }).from(cashSessions).where(eq(cashSessions.id, sale.cashSessionId)).for("share");
    if (session?.closedAt && cashOf(before) !== cashOf(after)) {
      return {
        ok: false as const,
        message: `La caja #${session.number} ya se cerró y su arqueo contó el efectivo: con la caja cerrada solo se cambia entre Yape, Plin, tarjeta y transferencia.`,
      };
    }
    await tx.delete(posPayments).where(eq(posPayments.saleId, sale.id));
    await tx.insert(posPayments).values(after.map((p) => ({ saleId: sale.id, ...p })));
    await tx.update(posSales).set({ changeCents: settled.changeCents }).where(eq(posSales.id, sale.id));
    await tx.insert(posPaymentChanges).values({ saleId: sale.id, before, after, reason: parsed.data.reason || null, userId: input.userId });
    return { ok: true as const };
  });
}

const changedBy = alias(users, "changed_by");

/** Los cambios del medio de pago de una venta, del más nuevo al más viejo. */
export async function listPaymentChanges(db: Db, saleId: string) {
  return db
    .select({
      id: posPaymentChanges.id,
      before: posPaymentChanges.before,
      after: posPaymentChanges.after,
      reason: posPaymentChanges.reason,
      createdAt: posPaymentChanges.createdAt,
      userName: changedBy.name,
    })
    .from(posPaymentChanges)
    .leftJoin(changedBy, eq(changedBy.id, posPaymentChanges.userId))
    .where(eq(posPaymentChanges.saleId, saleId))
    .orderBy(desc(posPaymentChanges.createdAt));
}
export type PaymentChange = Awaited<ReturnType<typeof listPaymentChanges>>[number];

// ─── Lectura ─────────────────────────────────────────────────────────────────

export const POS_SALES_PAGE_SIZE = 40;
const SALES_ID = sql.raw(`"pos_sales"."id"`);
const seller = alias(users, "seller");

export async function listPosSales(db: Db, { q, sessionId, page = 1 }: { q?: string; sessionId?: string; page?: number } = {}) {
  const conditions: SQL[] = [];
  if (sessionId) conditions.push(eq(posSales.cashSessionId, sessionId));
  if (q?.trim()) {
    const term = q.trim();
    const like = `%${term}%`;
    const [series, num] = term.toUpperCase().split("-");
    conditions.push(
      or(
        ilike(posSales.customerName, like),
        ilike(posSales.customerDocumentNumber, like),
        num && /^\d+$/.test(num) ? and(eq(posSales.series, series), eq(posSales.number, Number(num))) : undefined,
      )!,
    );
  }
  const where = conditions.length ? and(...conditions) : undefined;
  const [rows, [{ total }]] = await Promise.all([
    db
      .select({
        id: posSales.id,
        documentType: posSales.documentType,
        series: posSales.series,
        number: posSales.number,
        createdAt: posSales.createdAt,
        customerName: posSales.customerName,
        customerDocumentNumber: posSales.customerDocumentNumber,
        totalCents: posSales.totalCents,
        status: posSales.status,
        channel: posSales.channel,
        sunatStatus: posSales.sunatStatus,
        sellerName: seller.name,
        warehouseCode: warehouses.code,
        methods: sql<string>`(select string_agg(distinct p.method::text, ',') from ${posPayments} p where p.sale_id = ${SALES_ID})`,
        units: sql<number>`(select coalesce(sum(i.quantity), 0)::int from ${posSaleItems} i where i.sale_id = ${SALES_ID})`,
      })
      .from(posSales)
      .innerJoin(warehouses, eq(warehouses.id, posSales.warehouseId))
      .leftJoin(seller, eq(seller.id, posSales.sellerId))
      .where(where)
      .orderBy(desc(posSales.createdAt))
      .limit(POS_SALES_PAGE_SIZE)
      .offset((page - 1) * POS_SALES_PAGE_SIZE),
    db.select({ total: sql<number>`count(*)::int` }).from(posSales).where(where),
  ]);
  return { rows, total, page, pageCount: Math.max(1, Math.ceil(total / POS_SALES_PAGE_SIZE)) };
}

const voidedBy = alias(users, "voided_by");

export async function getPosSale(db: Db, id: string) {
  const [sale] = await db
    .select({
      sale: posSales,
      warehouseName: warehouses.name,
      warehouseAddress: warehouses.address,
      sellerName: seller.name,
      voidedByName: voidedBy.name,
      sessionNumber: cashSessions.number,
      sessionClosedAt: cashSessions.closedAt,
    })
    .from(posSales)
    .innerJoin(warehouses, eq(warehouses.id, posSales.warehouseId))
    .innerJoin(cashSessions, eq(cashSessions.id, posSales.cashSessionId))
    .leftJoin(seller, eq(seller.id, posSales.sellerId))
    .leftJoin(voidedBy, eq(voidedBy.id, posSales.voidedBy))
    .where(eq(posSales.id, id))
    .limit(1);
  if (!sale) return null;
  const [items, payments] = await Promise.all([
    db.select().from(posSaleItems).where(eq(posSaleItems.saleId, id)).orderBy(asc(posSaleItems.productName), asc(posSaleItems.sku)),
    db.select().from(posPayments).where(eq(posPayments.saleId, id)),
  ]);
  return { ...sale.sale, warehouseName: sale.warehouseName, warehouseAddress: sale.warehouseAddress, sellerName: sale.sellerName, voidedByName: sale.voidedByName, sessionNumber: sale.sessionNumber, sessionClosedAt: sale.sessionClosedAt, items, payments };
}
export type PosSaleDetail = NonNullable<Awaited<ReturnType<typeof getPosSale>>>;

/**
 * Nombre del cliente por su DNI o RUC: de una venta anterior en tienda o de un pedido de la web. El correo sale solo
 * de las ventas en tienda (el que dio en la caja); el de la web no se le muestra al vendedor.
 */
export async function findCustomerByDocument(db: Db, documentNumber: string): Promise<{ documentType: (typeof documentType.enumValues)[number] | null; name: string | null; email?: string | null } | null> {
  const doc = documentNumber.trim();
  if (doc.length < 8) return null;
  const [[fromStore], [withEmail]] = await Promise.all([
    db
      .select({ documentType: posSales.customerDocumentType, name: posSales.customerName })
      .from(posSales)
      .where(and(eq(posSales.customerDocumentNumber, doc), sql`${posSales.customerName} is not null`))
      .orderBy(desc(posSales.createdAt))
      .limit(1),
    db
      .select({ email: posSales.customerEmail })
      .from(posSales)
      .where(and(eq(posSales.customerDocumentNumber, doc), sql`${posSales.customerEmail} is not null`))
      .orderBy(desc(posSales.createdAt))
      .limit(1),
  ]);
  if (fromStore?.name) return { ...fromStore, email: withEmail?.email ?? null };
  const [fromWeb] = await db.select({ documentType: customers.documentType, name: customers.name }).from(customers).where(eq(customers.documentNumber, doc)).limit(1);
  return fromWeb ? { ...fromWeb, email: withEmail?.email ?? null } : null;
}

/**
 * Boletas, facturas y notas de crédito sin respuesta de SUNAT o rechazadas, y ventas anuladas cuya baja SUNAT rechazó
 * (el comprobante sigue vigente): el menú avisa cuántas hay.
 */
export async function countSunatIssues(db: Db) {
  const [[sales], [returns]] = await Promise.all([
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(posSales)
      .where(
        or(
          and(eq(posSales.status, "pagada"), inArray(posSales.sunatStatus, ["pendiente", "rechazado"])),
          and(eq(posSales.status, "anulada"), eq(posSales.sunatVoidStatus, "RECHAZADO")),
        ),
      ),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(posReturns)
      .where(inArray(posReturns.sunatStatus, ["pendiente", "rechazado"])),
  ]);
  return sales.n + returns.n;
}

/** La caja la maneja quien la abrió; el admin, cualquiera. */
export async function canManageSession(db: Db, sessionId: string, user: { id: string; role: string }) {
  if (user.role === "admin") return true;
  const [session] = await db.select({ openedBy: cashSessions.openedBy }).from(cashSessions).where(eq(cashSessions.id, sessionId)).limit(1);
  return session?.openedBy === user.id;
}
