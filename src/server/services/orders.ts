import { and, asc, desc, eq, gte, ilike, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { normalizePhone, type CheckoutInput } from "@/lib/checkout-schema";
import { COURIER_NAME, orderCourier, type Courier, type CourierGuide } from "@/lib/couriers";
import { allocateCouponDiscount } from "@/lib/coupons";
import { canTransition, OPEN_STATUSES, PAID_STATUSES, RESTOCK_STATUSES, WALLET_PROOF_WINDOW_HOURS, type OrderStatus } from "@/lib/order-status";
import { allocateOutfitPrice, outfitLineKey } from "@/lib/outfits";
import { priceLines } from "@/lib/pricing";
import { shippingOptions, type ShippingKind } from "@/lib/shipping";
import type { Db } from "../db/client";
import { customers, orderItems, orders, orderStatusHistory, products, productVariants, refundItems, refunds, stockMovements, users } from "../db/schema";
import { getOutfitSnapshots, getVariantSnapshots } from "./cart";
import { claimCoupon } from "./coupons";
import { getDistrict, listShippingMethods, toShippingInfo } from "./shipping";
import { InsufficientStockError, moveStock } from "./stock";

/**
 * `orders.id` con el nombre de la tabla, para subconsultas sobre order_items. En un select de una sola tabla Drizzle
 * escribe las columnas sin tabla ("id"), y dentro de `from order_items` eso sería order_items.id.
 */
export const ORDERS_ID = sql.raw(`"orders"."id"`);

/** Lo devuelto de cada pedido (las devoluciones pendientes de confirmar cuentan como hechas, igual que en el pedido). */
const refundedCents = () => sql<number>`(select coalesce(sum(${refunds.amountCents}), 0)::int from ${refunds} where ${refunds.orderId} = ${ORDERS_ID})`;

export type PlaceOrderResult =
  | { ok: true; orderId: string; number: number; totalCents: number; productSlugs: string[]; soldOut: boolean; shippingKind: ShippingKind }
  | { ok: false; code: "unavailable" | "out_of_stock"; variantIds: string[] }
  | { ok: false; code: "shipping" | "address" | "agency" | "coupon"; message: string };

/** El cupón no vale (se lanza dentro de la transacción para deshacerla). */
class CouponRejectedError extends Error {}

/**
 * Crea el pedido. El precio, las promos y el envío se recalculan aquí (no se confía en el navegador), y el
 * stock se descuenta en la misma transacción con `stock = stock - n WHERE stock >= n`: si dos personas compran
 * la última unidad a la vez, solo una lo logra y la otra recibe "out_of_stock" sin que se venda de más.
 * Los conjuntos descuentan el stock de cada pieza (el mismo que su venta por separado). En los errores, `variantIds`
 * son las claves de las líneas del carrito (la variante, o la del conjunto).
 */
export async function placeOrder(db: Db, input: CheckoutInput): Promise<PlaceOrderResult> {
  // Prendas sueltas por variante y conjuntos por línea (mismo conjunto con las mismas tallas = una línea).
  const quantities = new Map<string, number>();
  const outfitRequests = new Map<string, { outfitId: string; variantIds: string[]; quantity: number }>();
  for (const item of input.items) {
    if ("outfitId" in item) {
      const key = outfitLineKey(item.outfitId, item.variantIds);
      const prev = outfitRequests.get(key);
      outfitRequests.set(key, { outfitId: item.outfitId, variantIds: item.variantIds, quantity: (prev?.quantity ?? 0) + item.quantity });
    } else {
      quantities.set(item.variantId, (quantities.get(item.variantId) ?? 0) + item.quantity);
    }
  }
  const variantIds = [...quantities.keys()].sort();
  const outfitKeys = [...outfitRequests.keys()];

  const [snapshots, outfitSnapshots] = await Promise.all([
    getVariantSnapshots(db, variantIds),
    getOutfitSnapshots(db, [...outfitRequests.values()]),
  ]);
  const byId = new Map(snapshots.map((s) => [s.variantId, s]));
  const outfitByKey = new Map(outfitSnapshots.map((s) => [s.variantId, s]));
  const unavailable = [...variantIds.filter((id) => !byId.get(id)?.available), ...outfitKeys.filter((key) => !outfitByKey.get(key)?.available)];
  if (unavailable.length) return { ok: false, code: "unavailable", variantIds: unavailable };

  // Lo que se descuenta de cada variante: sus unidades sueltas más las de los conjuntos que la llevan.
  const demand = new Map<string, number>();
  const linesUsing = new Map<string, string[]>();
  const stockOf = new Map<string, number>();
  const need = (variantId: string, qty: number, lineKey: string, stock: number) => {
    demand.set(variantId, (demand.get(variantId) ?? 0) + qty);
    linesUsing.set(variantId, [...new Set([...(linesUsing.get(variantId) ?? []), lineKey])]);
    stockOf.set(variantId, stock);
  };
  for (const id of variantIds) need(id, quantities.get(id)!, id, byId.get(id)!.stock);
  for (const key of outfitKeys) {
    for (const piece of outfitByKey.get(key)!.outfit.pieces) need(piece.variantId, outfitRequests.get(key)!.quantity, key, piece.stock);
  }
  const shortLines = (ids: string[]) => [...new Set(ids.flatMap((id) => linesUsing.get(id) ?? [id]))];
  const short = [...demand.keys()].filter((id) => stockOf.get(id)! < demand.get(id)!);
  if (short.length) return { ok: false, code: "out_of_stock", variantIds: shortLines(short) };

  const methods = (await listShippingMethods(db)).map(toShippingInfo);
  const district = input.ubigeo ? await getDistrict(db, input.ubigeo) : null;
  const option = shippingOptions(methods, district).find((o) => o.slug === input.shippingMethod);
  if (!option) return { ok: false, code: "shipping", message: "Esa forma de entrega no está disponible para tu distrito." };
  // Delivery: dirección. Agencia (Shalom, Olva): la agencia de destino donde recoge.
  const isAgency = option.kind === "agency";
  if (option.needsAddress && !district) return { ok: false, code: "address", message: "Elige tu distrito." };
  if (option.kind === "lima_delivery" && !input.address) return { ok: false, code: "address", message: "Escribe la dirección de entrega." };
  if (isAgency && !input.agencyName) return { ok: false, code: "agency", message: "Escribe la agencia donde recogerás tu pedido." };

  // Los conjuntos tienen su precio y no entran en las promos "N x S/".
  const pricing = priceLines([
    ...variantIds.map((id) => ({
      variantId: id,
      quantity: quantities.get(id)!,
      unitPriceCents: byId.get(id)!.priceCents,
      promotion: byId.get(id)!.promotion,
    })),
    ...outfitKeys.map((key) => ({ variantId: key, quantity: outfitRequests.get(key)!.quantity, unitPriceCents: outfitByKey.get(key)!.priceCents, promotion: null })),
  ]);
  const lineById = new Map(pricing.lines.map((l) => [l.variantId, l]));
  // Para el cupón: de qué producto es cada línea (la prenda, o el conjunto) y lo que cuesta después de las promos.
  const couponLines = pricing.lines.map((l) => ({
    productSlug: byId.get(l.variantId)?.productSlug ?? outfitByKey.get(l.variantId)!.productSlug,
    totalCents: l.totalCents,
  }));
  const stockIds = [...demand.keys()].sort(); // siempre en el mismo orden: dos compras a la vez no se bloquean entre sí

  try {
    return await db.transaction(async (tx) => {
      // Primero el cupón: se bloquea y se cuentan sus usos aquí, así el último uso no se gasta dos veces.
      const coupon = input.couponCode
        ? await claimCoupon(tx, input.couponCode, couponLines, { email: input.email, documentNumber: input.documentNumber })
        : null;
      if (coupon && !coupon.ok) throw new CouponRejectedError(coupon.message);
      const couponCents = coupon?.ok ? coupon.discountCents : 0;
      // El cupón repartido entre las líneas a las que se aplica (prendas sueltas y conjuntos), para saber lo pagado por
      // cada prenda. Las demás llevan 0.
      const couponShares = coupon?.ok ? coupon.shares : pricing.lines.map(() => 0);
      const couponByLine = new Map(pricing.lines.map((l, i) => [l.variantId, couponShares[i]]));
      const totalCents = pricing.totalCents - couponCents + option.priceCents;

      const [customer] = await tx
        .insert(customers)
        .values({
          name: input.name,
          email: input.email,
          phone: input.phone,
          documentType: input.documentType,
          documentNumber: input.documentNumber,
        })
        .onConflictDoUpdate({
          target: customers.email,
          set: { name: input.name, phone: input.phone, documentType: input.documentType, documentNumber: input.documentNumber, updatedAt: new Date() },
        })
        .returning({ id: customers.id });

      const balances = await moveStock(
        tx,
        stockIds.map((id) => ({ variantId: id, quantity: -demand.get(id)! })),
        { type: "venta_web", requireActive: true },
      );
      const soldOut = balances.some((b) => b.quantity === 0);

      const [order] = await tx
        .insert(orders)
        .values({
          customerId: customer.id,
          status: "pendiente",
          customerName: input.name,
          email: input.email,
          phone: input.phone,
          documentType: input.documentType,
          documentNumber: input.documentNumber,
          invoiceType: input.invoiceType,
          ruc: input.invoiceType === "factura" ? input.ruc : null,
          businessName: input.invoiceType === "factura" ? input.businessName : null,
          shippingMethodId: option.id,
          shippingMethodName: option.name,
          shippingKind: option.kind,
          paymentOnDelivery: option.paymentOnDelivery,
          ubigeo: option.needsAddress ? district!.ubigeo : null,
          department: option.needsAddress ? district!.department : null,
          province: option.needsAddress ? district!.province : null,
          district: option.needsAddress ? district!.name : null,
          address: option.kind === "lima_delivery" ? input.address : null,
          addressReference: option.kind === "lima_delivery" ? input.addressReference : null,
          agencyName: isAgency ? input.agencyName : null,
          agencyId: isAgency ? (input.agencyId ?? null) : null,
          paymentMethod: input.paymentMethod,
          subtotalCents: pricing.subtotalCents,
          discountCents: pricing.discountCents,
          couponId: coupon?.ok ? coupon.id : null,
          couponCode: coupon?.ok ? coupon.coupon.code : null,
          couponDiscountCents: couponCents,
          shippingCents: option.priceCents,
          totalCents,
          promotions: pricing.promotions
            .filter((p) => p.discountCents > 0)
            .map((p) => ({ id: p.id, name: p.name, quantity: p.quantity, bundlePriceCents: p.bundlePriceCents, discountCents: p.discountCents })),
          customerNote: input.note,
        })
        .returning({ id: orders.id, number: orders.number });
      // El stock se descuenta antes de crear el pedido (si no alcanza, no se gasta un número): ahora se enlaza.
      await tx.update(stockMovements).set({ orderId: order.id }).where(inArray(stockMovements.id, balances.map((b) => b.movementId)));

      const variantRows = variantIds.length
        ? await tx
            .select({ id: productVariants.id, sku: productVariants.sku, productId: productVariants.productId })
            .from(productVariants)
            .where(inArray(productVariants.id, variantIds))
        : [];
      const variantInfo = new Map(variantRows.map((v) => [v.id, v]));

      const singleItems = variantIds.map((id) => {
        const s = byId.get(id)!;
        const line = lineById.get(id)!;
        return {
          orderId: order.id,
          variantId: id,
          productId: variantInfo.get(id)?.productId ?? null,
          productName: s.productName,
          productSlug: s.productSlug,
          sku: variantInfo.get(id)?.sku ?? "",
          colorName: s.colorName,
          sizeLabel: s.sizeLabel,
          image: s.image,
          unitPriceCents: s.priceCents,
          compareAtPriceCents: s.compareAtPriceCents,
          quantity: quantities.get(id)!,
          discountCents: line.discountCents,
          totalCents: line.totalCents,
          couponDiscountCents: couponByLine.get(id)!,
        };
      });
      // Conjuntos: una fila por pieza, con el precio del conjunto repartido (el total del conjunto cuadra exacto).
      const outfitItems = outfitKeys.flatMap((key, index) => {
        const snapshot = outfitByKey.get(key)!;
        const { quantity } = outfitRequests.get(key)!;
        const shares = allocateOutfitPrice(snapshot.priceCents, snapshot.outfit.pieces.map((p) => p.priceCents));
        const pieceCoupon = allocateCouponDiscount(couponByLine.get(key)!, shares.map((s) => s * quantity));
        return snapshot.outfit.pieces.map((piece, i) => ({
          orderId: order.id,
          variantId: piece.variantId,
          productId: piece.productId,
          productName: piece.productName,
          productSlug: piece.productSlug,
          sku: piece.sku,
          colorName: piece.colorName,
          sizeLabel: piece.sizeLabel,
          image: piece.image,
          unitPriceCents: shares[i],
          compareAtPriceCents: piece.priceCents > shares[i] ? piece.priceCents : null,
          quantity,
          discountCents: 0,
          totalCents: shares[i] * quantity,
          couponDiscountCents: pieceCoupon[i],
          outfitId: snapshot.outfit.id,
          outfitName: snapshot.productName,
          outfitLine: index + 1,
        }));
      });
      await tx.insert(orderItems).values([...singleItems, ...outfitItems]);
      await tx.insert(orderStatusHistory).values({ orderId: order.id, toStatus: "pendiente", note: "Pedido creado en la web" });

      return {
        ok: true as const,
        orderId: order.id,
        number: order.number,
        totalCents,
        // Fichas a refrescar: las prendas vendidas y los conjuntos (su ficha muestra el stock de cada pieza).
        productSlugs: [
          ...new Set([
            ...variantIds.map((id) => byId.get(id)!.productSlug),
            ...outfitKeys.flatMap((key) => [outfitByKey.get(key)!.productSlug, ...outfitByKey.get(key)!.outfit.pieces.map((p) => p.productSlug)]),
          ]),
        ],
        soldOut,
        shippingKind: option.kind,
      };
    });
  } catch (error) {
    if (error instanceof InsufficientStockError) return { ok: false, code: "out_of_stock", variantIds: shortLines([error.variantId]) };
    if (error instanceof CouponRejectedError) return { ok: false, code: "coupon", message: error.message };
    throw error;
  }
}

// ─── Lectura ─────────────────────────────────────────────────────────────────

async function loadOrder(db: Db, where: ReturnType<typeof eq>) {
  const [order] = await db.select().from(orders).where(where).limit(1);
  if (!order) return null;
  const [items, history, refundRows, refundedItems] = await Promise.all([
    db.select().from(orderItems).where(eq(orderItems.orderId, order.id)).orderBy(asc(orderItems.productName)),
    db
      .select({
        id: orderStatusHistory.id,
        fromStatus: orderStatusHistory.fromStatus,
        toStatus: orderStatusHistory.toStatus,
        note: orderStatusHistory.note,
        customerMessage: orderStatusHistory.customerMessage,
        createdAt: orderStatusHistory.createdAt,
        changedByName: users.name,
      })
      .from(orderStatusHistory)
      .leftJoin(users, eq(users.id, orderStatusHistory.changedBy))
      .where(eq(orderStatusHistory.orderId, order.id))
      .orderBy(asc(orderStatusHistory.createdAt)),
    db
      .select({
        id: refunds.id,
        paymentId: refunds.paymentId,
        method: refunds.method,
        status: refunds.status,
        providerId: refunds.providerId,
        amountCents: refunds.amountCents,
        reason: refunds.reason,
        note: refunds.note,
        customerMessage: refunds.customerMessage,
        createdAt: refunds.createdAt,
        createdByName: users.name,
      })
      .from(refunds)
      .leftJoin(users, eq(users.id, refunds.createdBy))
      .where(eq(refunds.orderId, order.id))
      .orderBy(asc(refunds.createdAt)),
    db
      .select({ refundId: refundItems.refundId, orderItemId: refundItems.orderItemId, quantity: refundItems.quantity })
      .from(refundItems)
      .innerJoin(refunds, eq(refunds.id, refundItems.refundId))
      .where(eq(refunds.orderId, order.id)),
  ]);
  const orderRefunds = refundRows.map((r) => ({ ...r, items: refundedItems.filter((i) => i.refundId === r.id).map(({ refundId: _, ...i }) => i) }));
  return { ...order, items, history, refunds: orderRefunds };
}

export type OrderDetail = NonNullable<Awaited<ReturnType<typeof loadOrder>>>;

export function getOrderByNumber(db: Db, number: number) {
  return loadOrder(db, eq(orders.number, number));
}

/** Pedido completo (con notas internas): solo para el equipo y los emails. */
export function getOrderById(db: Db, id: string) {
  return loadOrder(db, eq(orders.id, id));
}

/** Vista del cliente (por el id no adivinable del enlace). Sin notas internas. */
export async function getOrderForCustomer(db: Db, id: string) {
  const order = await loadOrder(db, eq(orders.id, id));
  if (!order) return null;
  const { internalNote: _internal, history, refunds: orderRefunds, ...rest } = order;
  return {
    ...rest,
    history: history.map(({ changedByName: _by, note: _note, ...h }) => h),
    // Solo las devoluciones confirmadas, sin la nota interna ni quién la hizo.
    refunds: orderRefunds
      .filter((r) => r.status === "hecha")
      .map(({ note: _note, createdByName: _by, providerId: _provider, paymentId: _payment, ...r }) => r),
  };
}

/**
 * Rastreo público con solo el número de pedido. Como el número es correlativo (cualquiera puede probar otro), no
 * devuelve datos personales ni lo que sirva para retirar el pedido (dirección, agencia, mensajes con claves): solo
 * el estado, sus fechas y la forma de entrega. El detalle completo está en /pedido/[id] (enlace del email) o con
 * findOrderIdForTracking.
 *
 * `courierGuide` es solo para consultar a Shalom u Olva los pasos del envío: no se manda al navegador, porque con el
 * N° de orden y el código de Shalom se retira el paquete (y en la web de Olva la guía muestra los nombres).
 */
export async function getOrderTracking(db: Db, number: number) {
  const [row] = await db
    .select({
      id: orders.id,
      number: orders.number,
      status: orders.status,
      createdAt: orders.createdAt,
      shippingKind: orders.shippingKind,
      shippingMethodName: orders.shippingMethodName,
      trackingNumber: orders.trackingNumber,
      trackingCode: orders.trackingCode,
    })
    .from(orders)
    .where(eq(orders.number, number))
    .limit(1);
  if (!row) return null;
  const history = await db
    .select({ status: orderStatusHistory.toStatus, at: orderStatusHistory.createdAt })
    .from(orderStatusHistory)
    .where(eq(orderStatusHistory.orderId, row.id))
    .orderBy(asc(orderStatusHistory.createdAt));
  const { id: _id, trackingNumber, trackingCode, ...rest } = row;
  const courier = orderCourier(row);
  return {
    order: { ...rest, history },
    courierGuide: courier && trackingNumber && trackingCode ? { courier, number: trackingNumber, code: trackingCode } : null,
  };
}

export type OrderTracking = NonNullable<Awaited<ReturnType<typeof getOrderTracking>>>["order"];

/**
 * Detalle completo desde /tracking: además del número se pide el celular o el email de la compra.
 * Devuelve el id (no adivinable) para ir a /pedido/[id], o null si no coincide.
 */
export async function findOrderIdForTracking(db: Db, number: number, contact: string): Promise<string | null> {
  const [order] = await db.select({ id: orders.id, email: orders.email, phone: orders.phone }).from(orders).where(eq(orders.number, number)).limit(1);
  if (!order) return null;
  const value = contact.trim();
  const matches = value.includes("@") ? value.toLowerCase() === order.email.toLowerCase() : normalizePhone(value) === normalizePhone(order.phone);
  return matches ? order.id : null;
}

export type OrderListFilter = { status?: OrderStatus | "abiertos"; q?: string; page?: number; customerId?: string };
export const ORDERS_PAGE_SIZE = 25;

export async function listOrders(db: Db, filter: OrderListFilter = {}) {
  const conditions = [];
  if (filter.status === "abiertos") conditions.push(inArray(orders.status, OPEN_STATUSES));
  else if (filter.status) conditions.push(eq(orders.status, filter.status));
  if (filter.customerId) conditions.push(eq(orders.customerId, filter.customerId));
  const q = filter.q?.trim();
  if (q) {
    const number = Number(q.replace(/^#/, ""));
    const like = `%${q}%`;
    conditions.push(
      or(
        Number.isInteger(number) && number > 0 ? eq(orders.number, number) : undefined,
        ilike(orders.customerName, like),
        ilike(orders.email, like),
        ilike(orders.phone, like),
        ilike(orders.documentNumber, like),
      )!,
    );
  }
  const where = conditions.length ? and(...conditions) : undefined;
  const page = Math.max(1, filter.page ?? 1);

  const [rows, [{ total }]] = await Promise.all([
    db
      .select({
        id: orders.id,
        number: orders.number,
        status: orders.status,
        customerName: orders.customerName,
        phone: orders.phone,
        totalCents: orders.totalCents,
        shippingMethodName: orders.shippingMethodName,
        district: orders.district,
        paymentMethod: orders.paymentMethod,
        createdAt: orders.createdAt,
        units: sql<number>`(select coalesce(sum(${orderItems.quantity}), 0)::int from ${orderItems} where ${orderItems.orderId} = ${ORDERS_ID})`,
        refundedCents: refundedCents(),
      })
      .from(orders)
      .where(where)
      .orderBy(desc(orders.createdAt))
      .limit(ORDERS_PAGE_SIZE)
      .offset((page - 1) * ORDERS_PAGE_SIZE),
    db.select({ total: sql<number>`count(*)::int` }).from(orders).where(where),
  ]);
  return { rows, total, page, pageCount: Math.max(1, Math.ceil(total / ORDERS_PAGE_SIZE)) };
}

export async function countOrdersByStatus(db: Db) {
  const rows = await db.select({ status: orders.status, count: sql<number>`count(*)::int` }).from(orders).groupBy(orders.status);
  return Object.fromEntries(rows.map((r) => [r.status, r.count])) as Partial<Record<OrderStatus, number>>;
}

// ─── Cambios de estado ───────────────────────────────────────────────────────

/** Un cambio de estado ya guardado: con esto se decide qué emails salen (ver order-notifications.ts). */
export type StatusChange = {
  orderId: string;
  /** Fila del historial (sirve de clave para no mandar el mismo email dos veces). */
  historyId: string;
  from: OrderStatus;
  to: OrderStatus;
  changedBy: string | null;
  restocked: boolean;
  paymentMethod: (typeof orders.$inferSelect)["paymentMethod"];
};

export type ChangeStatusResult =
  | { ok: true; restocked: boolean; productSlugs: string[]; change: StatusChange }
  | { ok: false; message: string };

/** Cambia el estado con historial. Al anular o rechazar devuelve el stock (una sola vez; las prendas agotadas no). */
export async function changeOrderStatus(
  db: Db,
  input: { orderId: string; to: OrderStatus; note?: string | null; customerMessage?: string | null; userId: string | null },
): Promise<ChangeStatusResult> {
  return db.transaction(async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.id, input.orderId)).for("update").limit(1);
    if (!order) return { ok: false, message: "El pedido no existe." };
    if (!canTransition(order.status, input.to)) return { ok: false, message: "Ese cambio de estado no está permitido." };

    // `restocked`: volvió al menos una prenda a la tienda. `stockReturned`: ya se hizo la cuenta (no se repite).
    let restocked = false;
    let stockReturned = false;
    let productSlugs: string[] = [];
    const now = new Date();
    if (RESTOCK_STATUSES.includes(input.to) && !order.stockRestoredAt) {
      const items = await tx
        .select({ id: orderItems.id, variantId: orderItems.variantId, quantity: orderItems.quantity, productSlug: orderItems.productSlug })
        .from(orderItems)
        .where(eq(orderItems.orderId, order.id));
      // Las prendas que se devolvieron por agotadas no existen: no vuelven al stock.
      const soldOut = await tx
        .select({ orderItemId: refundItems.orderItemId, quantity: sql<number>`sum(${refundItems.quantity})::int` })
        .from(refundItems)
        .innerJoin(refunds, eq(refunds.id, refundItems.refundId))
        .where(eq(refunds.orderId, order.id))
        .groupBy(refundItems.orderItemId);
      // Cada prenda vuelve al almacén del que salió (los pedidos de antes del kardex, al de la web).
      const origins = await tx
        .selectDistinct({ variantId: stockMovements.variantId, warehouseId: stockMovements.warehouseId })
        .from(stockMovements)
        .where(and(eq(stockMovements.orderId, order.id), eq(stockMovements.type, "venta_web")));
      const returned = new Set<string>();
      const changes = [];
      for (const item of items) {
        if (!item.variantId) continue; // la variante se borró del catálogo
        const quantity = item.quantity - (soldOut.find((s) => s.orderItemId === item.id)?.quantity ?? 0);
        if (quantity <= 0) continue;
        changes.push({ variantId: item.variantId, warehouseId: origins.find((o) => o.variantId === item.variantId)?.warehouseId, quantity });
        returned.add(item.productSlug);
      }
      await moveStock(tx, changes, { type: "anulacion_web", orderId: order.id, userId: input.userId, note: input.note });
      stockReturned = true;
      restocked = returned.size > 0;
      productSlugs = [...returned];
    }

    await tx
      .update(orders)
      .set({ status: input.to, updatedAt: now, ...(stockReturned ? { stockRestoredAt: now } : {}) })
      .where(eq(orders.id, order.id));
    const [history] = await tx
      .insert(orderStatusHistory)
      .values({
        orderId: order.id,
        fromStatus: order.status,
        toStatus: input.to,
        note: input.note?.trim() || null,
        customerMessage: input.customerMessage?.trim() || null,
        changedBy: input.userId,
      })
      .returning({ id: orderStatusHistory.id });
    return {
      ok: true,
      restocked,
      productSlugs,
      change: {
        orderId: order.id,
        historyId: history.id,
        from: order.status,
        to: input.to,
        changedBy: input.userId,
        restocked,
        paymentMethod: order.paymentMethod,
      },
    };
  });
}

/** Courier con seguimiento del pedido (Shalom u Olva, por su forma de entrega), o null. */
export async function getOrderCourier(db: Db, orderId: string): Promise<Courier | null> {
  const [row] = await db
    .select({ shippingKind: orders.shippingKind, shippingMethodName: orders.shippingMethodName })
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1);
  return row ? orderCourier(row) : null;
}

/**
 * Guía del courier para el seguimiento (Shalom: N° de orden y código; Olva: N° de tracking y año). `null` la borra.
 * Devuelve la que tenía antes (para dejar de vigilarla si cambió). Si cambia el número, la clave para recoger de la
 * guía anterior se borra (era de esa guía).
 */
export async function setOrderTracking(db: Db, orderId: string, tracking: CourierGuide | null): Promise<CourierGuide | null> {
  const [previous] = await db
    .select({ number: orders.trackingNumber, code: orders.trackingCode })
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1);
  // Sin guía antes (Olva la da recién al recibir el paquete) la clave de la guía creada sigue valiendo.
  const changed = Boolean(previous?.number) && previous.number !== tracking?.number;
  await db
    .update(orders)
    .set({ trackingNumber: tracking?.number ?? null, trackingCode: tracking?.code ?? null, ...(changed ? { pickupKey: null } : {}), updatedAt: new Date() })
    .where(eq(orders.id, orderId));
  return previous?.number ? { number: previous.number, code: previous.code ?? "" } : null;
}

/**
 * El courier avisó (webhook de la API propia) que entregó la guía: los pedidos "Enviado" con esa guía pasan a
 * "Entregado" como si lo marcara el equipo (historial y email al cliente), sin `changedBy`. En otro estado no se tocan.
 */
export async function markDeliveredByGuide(db: Db, courier: Courier, guideNumber: string): Promise<StatusChange[]> {
  const rows = await db
    .select({ id: orders.id, status: orders.status, shippingKind: orders.shippingKind, shippingMethodName: orders.shippingMethodName })
    .from(orders)
    .where(eq(orders.trackingNumber, guideNumber));
  const changes: StatusChange[] = [];
  for (const row of rows) {
    if (row.status !== "enviado" || orderCourier(row) !== courier) continue;
    const result = await changeOrderStatus(db, { orderId: row.id, to: "entregado", note: `${COURIER_NAME[courier]} avisó que se entregó.`, userId: null });
    if (result.ok) changes.push(result.change);
  }
  return changes;
}

export async function updateInternalNote(db: Db, orderId: string, note: string | null) {
  await db.update(orders).set({ internalNote: note?.trim() || null }).where(eq(orders.id, orderId));
}

// ─── Resumen del admin ───────────────────────────────────────────────────────

/** Inicio del día en Lima (UTC-5, sin horario de verano). */
export function startOfLimaDay(now: Date): Date {
  const lima = new Date(now.getTime() - 5 * 60 * 60 * 1000);
  return new Date(Date.UTC(lima.getUTCFullYear(), lima.getUTCMonth(), lima.getUTCDate()) + 5 * 60 * 60 * 1000);
}

export async function getDashboard(db: Db, now = new Date()) {
  const today = startOfLimaDay(now);
  const last30 = new Date(today.getTime() - 29 * 24 * 60 * 60 * 1000);
  const paid = inArray(orders.status, PAID_STATUSES);

  // Ventas netas: lo pagado menos lo devuelto de esos mismos pedidos (los anulados ya no suman).
  const sales = (since: Date) =>
    db
      .select({
        count: sql<number>`count(*)::int`,
        total: sql<number>`coalesce(sum(${orders.totalCents}), 0)::int`,
        refunded: sql<number>`coalesce(sum(${refundedCents()}), 0)::int`,
      })
      .from(orders)
      .where(and(paid, gte(orders.createdAt, since)));

  const [[todayAll], [todayPaid], [monthPaid], byStatus, recent, lowStock] = await Promise.all([
    db.select({ count: sql<number>`count(*)::int` }).from(orders).where(gte(orders.createdAt, today)),
    sales(today),
    sales(last30),
    countOrdersByStatus(db),
    listOrders(db, { page: 1 }),
    db
      .select({
        variantId: productVariants.id,
        sku: productVariants.sku,
        stock: productVariants.stock,
        productId: products.id,
        productName: products.name,
      })
      .from(productVariants)
      .innerJoin(products, eq(products.id, productVariants.productId))
      .where(and(eq(productVariants.isActive, true), eq(products.status, "active"), lte(productVariants.stock, 1)))
      .orderBy(asc(productVariants.stock), asc(products.name))
      .limit(12),
  ]);

  return {
    ordersToday: todayAll.count,
    salesTodayCents: todayPaid.total - todayPaid.refunded,
    refundedTodayCents: todayPaid.refunded,
    sales30Cents: monthPaid.total - monthPaid.refunded,
    refunded30Cents: monthPaid.refunded,
    orders30: monthPaid.count,
    byStatus,
    open: OPEN_STATUSES.reduce((sum, s) => sum + (byStatus[s] ?? 0), 0),
    recent: recent.rows.slice(0, 8),
    lowStock,
  };
}

/** Pedidos pagados hechos en [since, until): para la conversión de /admin/visitas. */
export async function countPaidOrders(db: Db, since: Date, until: Date) {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(orders)
    .where(and(inArray(orders.status, PAID_STATUSES), gte(orders.createdAt, since), lt(orders.createdAt, until)));
  return row.count;
}

// ─── Clientes ────────────────────────────────────────────────────────────────

export async function listCustomers(db: Db, { q, page = 1 }: { q?: string; page?: number } = {}) {
  const like = q?.trim() ? `%${q.trim()}%` : null;
  const where = like
    ? or(ilike(customers.name, like), ilike(customers.email, like), ilike(customers.phone, like), ilike(customers.documentNumber, like))
    : undefined;
  const paidOnly = sql`${orders.status} in (${sql.join(
    PAID_STATUSES.map((s) => sql`${s}`),
    sql`, `,
  )})`;
  const [rows, [{ total }]] = await Promise.all([
    db
      .select({
        id: customers.id,
        name: customers.name,
        email: customers.email,
        phone: customers.phone,
        createdAt: customers.createdAt,
        orders: sql<number>`count(${orders.id})::int`,
        spentCents: sql<number>`coalesce(sum(${orders.totalCents} - ${refundedCents()}) filter (where ${paidOnly}), 0)::int`,
        lastOrderAt: sql<Date | null>`max(${orders.createdAt})`,
      })
      .from(customers)
      .leftJoin(orders, eq(orders.customerId, customers.id))
      .where(where)
      .groupBy(customers.id)
      .orderBy(sql`max(${orders.createdAt}) desc nulls last`)
      .limit(ORDERS_PAGE_SIZE)
      .offset((Math.max(1, page) - 1) * ORDERS_PAGE_SIZE),
    db.select({ total: sql<number>`count(*)::int` }).from(customers).where(where),
  ]);
  return { rows, total, page, pageCount: Math.max(1, Math.ceil(total / ORDERS_PAGE_SIZE)) };
}

export async function getCustomer(db: Db, id: string) {
  const [customer] = await db.select().from(customers).where(eq(customers.id, id)).limit(1);
  if (!customer) return null;
  const orderList = await listOrders(db, { customerId: id });
  const [stats] = await db
    .select({
      spentCents: sql<number>`coalesce(sum(${orders.totalCents} - ${refundedCents()}), 0)::int`,
      paidOrders: sql<number>`count(*)::int`,
    })
    .from(orders)
    .where(and(eq(orders.customerId, id), inArray(orders.status, PAID_STATUSES)));
  return { ...customer, orders: orderList.rows, totalOrders: orderList.total, ...stats };
}

export async function updateCustomerNotes(db: Db, id: string, notes: string | null) {
  await db.update(customers).set({ notes: notes?.trim() || null }).where(eq(customers.id, id));
}

/** Minutos que un pedido con tarjeta puede esperar el pago antes de liberar su stock. */
export const CARD_PAYMENT_WINDOW_MINUTES = 60;

/**
 * Anula los pedidos sin pagar y devuelve su stock (lo corren el cron, cada 30 minutos, y cada pedido nuevo): con tarjeta
 * a los 60 minutos y con Yape/Plin a las `WALLET_PROOF_WINDOW_HOURS` horas sin captura (con captura pasan a "Pago por
 * verificar" y no vencen). Los de "Coordinar por WhatsApp" no se anulan solos: el equipo decide.
 */
export async function expireUnpaidOrders(db: Db, now = new Date()): Promise<{ numbers: number[]; productSlugs: string[]; changes: StatusChange[] }> {
  const cardBefore = new Date(now.getTime() - CARD_PAYMENT_WINDOW_MINUTES * 60 * 1000);
  const walletBefore = new Date(now.getTime() - WALLET_PROOF_WINDOW_HOURS * 60 * 60 * 1000);
  const stale = await db
    .select({ id: orders.id, number: orders.number, paymentMethod: orders.paymentMethod })
    .from(orders)
    .where(
      and(
        eq(orders.status, "pendiente"),
        isNull(orders.stockRestoredAt),
        or(
          and(eq(orders.paymentMethod, "tarjeta"), lte(orders.createdAt, cardBefore)),
          and(eq(orders.paymentMethod, "yape_plin"), lte(orders.createdAt, walletBefore)),
        ),
      ),
    );
  const numbers: number[] = [];
  const productSlugs = new Set<string>();
  const changes: StatusChange[] = [];
  for (const order of stale) {
    const result = await changeOrderStatus(db, {
      orderId: order.id,
      to: "anulado",
      note:
        order.paymentMethod === "tarjeta"
          ? `Anulado automáticamente: no se recibió el pago con tarjeta en ${CARD_PAYMENT_WINDOW_MINUTES} minutos.`
          : `Anulado automáticamente: no se subió la captura del pago con Yape o Plin en ${WALLET_PROOF_WINDOW_HOURS} horas.`,
      userId: null,
    });
    if (result.ok) {
      numbers.push(order.number);
      changes.push(result.change);
      for (const slug of result.productSlugs) productSlugs.add(slug);
    }
  }
  return { numbers, productSlugs: [...productSlugs], changes };
}
