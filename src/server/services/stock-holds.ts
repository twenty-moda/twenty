/**
 * Prendas falladas (pedido de TWENTY, 01/12/2026: separaban las prendas con falla sin sacarlas del stock y después
 * sobraba o faltaba). Se separan de la venta por una falla u otro motivo, y luego vuelven a la venta o se dan de baja.
 * Lo usa todo el equipo y cada paso guarda quién lo hizo. El stock se mueve en `stock.ts`.
 */
import { and, asc, desc, eq, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { HOLD_REASON_LABEL, HOLD_REASONS, type HoldReason } from "@/lib/inventory";
import type { Db } from "../db/client";
import { colors, products, productVariants, sizes, stockHoldActionKind, stockHoldActions, stockHolds, users, warehouses } from "../db/schema";
import type { ServiceResult } from "./admin-products";
import { InsufficientStockError, moveStock } from "./stock";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type HoldActionKind = (typeof stockHoldActionKind.enumValues)[number];

/** Lo que dice el kardex: «Falla: costura abierta». */
const movementNote = (reason: HoldReason, note: string | null) => (note ? `${HOLD_REASON_LABEL[reason]}: ${note}` : HOLD_REASON_LABEL[reason]);

async function productSlugs(tx: Tx, variantIds: string[]) {
  const rows = await tx
    .selectDistinct({ slug: products.slug })
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(inArray(productVariants.id, variantIds));
  return rows.map((r) => r.slug);
}

// ─── Separar ─────────────────────────────────────────────────────────────────

export const holdInputSchema = z
  .object({
    warehouseId: z.uuid(),
    reason: z.enum(HOLD_REASONS),
    note: z.string().trim().max(300).nullable(),
    lines: z
      .array(z.object({ variantId: z.uuid(), quantity: z.number().int().positive("La cantidad debe ser mayor que 0").max(1000) }))
      .min(1, "Agrega al menos una prenda.")
      .max(200),
  })
  .superRefine((v, ctx) => {
    if (v.reason === "otro" && !v.note) ctx.addIssue({ code: "custom", path: ["note"], message: "Escribe por qué se separa." });
  });
export type HoldInput = z.infer<typeof holdInputSchema>;

/**
 * Saca las prendas del stock (`separada`) y deja una fila por prenda en la lista de separadas, todo en una transacción:
 * si una no alcanza, no se separa ninguna. Devuelve las fichas a refrescar si es el almacén de la web.
 */
export async function separateGarments(db: Db, input: HoldInput, userId: string | null): Promise<ServiceResult<{ units: number; productSlugs: string[] }>> {
  const [warehouse] = await db
    .select({ id: warehouses.id, name: warehouses.name, isActive: warehouses.isActive, sellsOnline: warehouses.sellsOnline })
    .from(warehouses)
    .where(eq(warehouses.id, input.warehouseId));
  if (!warehouse?.isActive) return { ok: false, message: "Ese almacén no existe o está desactivado." };

  // Una fila por prenda, aunque se haya escaneado varias veces.
  const byVariant = new Map<string, number>();
  for (const l of input.lines) byVariant.set(l.variantId, (byVariant.get(l.variantId) ?? 0) + l.quantity);
  const variantIds = [...byVariant.keys()];
  const [{ count }] = await db.select({ count: sql<number>`count(*)::int` }).from(productVariants).where(inArray(productVariants.id, variantIds));
  if (count !== variantIds.length) return { ok: false, message: "Una de las prendas ya no existe. Recarga la página." };

  const note = input.note?.trim() || null;
  const units = [...byVariant.values()].reduce((s, n) => s + n, 0);
  try {
    return await db.transaction(async (tx) => {
      await moveStock(
        tx,
        [...byVariant].map(([variantId, quantity]) => ({ variantId, warehouseId: warehouse.id, quantity: -quantity })),
        { type: "separada", userId, note: movementNote(input.reason, note) },
      );
      await tx.insert(stockHolds).values([...byVariant].map(([variantId, quantity]) => ({ variantId, warehouseId: warehouse.id, reason: input.reason, note, quantity, userId })));
      return { ok: true as const, units, productSlugs: warehouse.sellsOnline ? await productSlugs(tx, variantIds) : [] };
    });
  } catch (error) {
    if (!(error instanceof InsufficientStockError)) throw error;
    const [variant] = await db.select({ sku: productVariants.sku }).from(productVariants).where(eq(productVariants.id, error.variantId));
    return { ok: false, message: `No alcanza el stock de ${variant?.sku ?? "una prenda"} en ${warehouse.name}.` };
  }
}

// ─── Volver a la venta o dar de baja ─────────────────────────────────────────

export const holdActionSchema = z.object({
  holdId: z.uuid(),
  kind: z.enum(stockHoldActionKind.enumValues),
  quantity: z.number().int().positive("La cantidad debe ser mayor que 0").max(1000),
});
export type HoldActionInput = z.infer<typeof holdActionSchema>;

/**
 * «Vuelve a la venta» devuelve las unidades al almacén de donde salieron (`vuelve_a_venta`); «Dar de baja» solo lo
 * anota (el stock ya salió al separarlas). La fila se bloquea: dos personas a la vez no resuelven las mismas unidades.
 */
export async function resolveHold(db: Db, input: HoldActionInput, userId: string | null): Promise<ServiceResult<{ productSlugs: string[] }>> {
  return db.transaction(async (tx) => {
    const [hold] = await tx.select().from(stockHolds).where(eq(stockHolds.id, input.holdId)).for("update");
    if (!hold) return { ok: false, message: "Esa prenda separada ya no existe. Recarga la página." };
    const pending = hold.quantity - hold.returnedQuantity - hold.writtenOffQuantity;
    if (pending === 0) return { ok: false, message: "Esa prenda ya no está separada. Recarga la página." };
    if (input.quantity > pending) return { ok: false, message: pending === 1 ? "Solo queda 1 unidad separada." : `Solo quedan ${pending} unidades separadas.` };

    let slugs: string[] = [];
    if (input.kind === "vuelve") {
      await moveStock(tx, [{ variantId: hold.variantId, warehouseId: hold.warehouseId, quantity: input.quantity }], {
        type: "vuelve_a_venta",
        userId,
        note: movementNote(hold.reason, hold.note),
      });
      const [warehouse] = await tx.select({ sellsOnline: warehouses.sellsOnline }).from(warehouses).where(eq(warehouses.id, hold.warehouseId));
      if (warehouse?.sellsOnline) slugs = await productSlugs(tx, [hold.variantId]);
    }
    await tx
      .update(stockHolds)
      .set(
        input.kind === "vuelve"
          ? { returnedQuantity: sql`${stockHolds.returnedQuantity} + ${input.quantity}` }
          : { writtenOffQuantity: sql`${stockHolds.writtenOffQuantity} + ${input.quantity}` },
      )
      .where(eq(stockHolds.id, hold.id));
    await tx.insert(stockHoldActions).values({ holdId: hold.id, kind: input.kind, quantity: input.quantity, userId });
    return { ok: true as const, productSlugs: slugs };
  });
}

// ─── Lista ───────────────────────────────────────────────────────────────────

export const HOLDS_PAGE_SIZE = 30;
const PENDING = sql<number>`(${stockHolds.quantity} - ${stockHolds.returnedQuantity} - ${stockHolds.writtenOffQuantity})`;

/** «Separadas ahora» (las que tienen unidades sin resolver) o el historial completo, de la más nueva a la más vieja. */
export async function listHolds(db: Db, { pendingOnly, q, page = 1 }: { pendingOnly: boolean; q?: string; page?: number }) {
  const conditions: SQL[] = [];
  if (pendingOnly) conditions.push(sql`${PENDING} > 0`);
  if (q?.trim()) {
    const like = `%${q.trim()}%`;
    conditions.push(or(ilike(productVariants.sku, like), ilike(products.name, like))!);
  }
  const where = conditions.length ? and(...conditions) : undefined;

  const [rows, [{ total }], [summary]] = await Promise.all([
    db
      .select({
        id: stockHolds.id,
        reason: stockHolds.reason,
        note: stockHolds.note,
        quantity: stockHolds.quantity,
        returnedQuantity: stockHolds.returnedQuantity,
        writtenOffQuantity: stockHolds.writtenOffQuantity,
        createdAt: stockHolds.createdAt,
        sku: productVariants.sku,
        productName: products.name,
        colorName: colors.name,
        sizeLabel: sizes.label,
        warehouseName: warehouses.name,
        userName: users.name,
      })
      .from(stockHolds)
      .innerJoin(productVariants, eq(productVariants.id, stockHolds.variantId))
      .innerJoin(products, eq(products.id, productVariants.productId))
      .innerJoin(colors, eq(colors.id, productVariants.colorId))
      .innerJoin(sizes, eq(sizes.id, productVariants.sizeId))
      .innerJoin(warehouses, eq(warehouses.id, stockHolds.warehouseId))
      .leftJoin(users, eq(users.id, stockHolds.userId))
      .where(where)
      .orderBy(desc(stockHolds.createdAt), asc(products.name), asc(sizes.position))
      .limit(HOLDS_PAGE_SIZE)
      .offset((page - 1) * HOLDS_PAGE_SIZE),
    db
      .select({ total: sql<number>`count(*)::int` })
      .from(stockHolds)
      .innerJoin(productVariants, eq(productVariants.id, stockHolds.variantId))
      .innerJoin(products, eq(products.id, productVariants.productId))
      .where(where),
    // Todo lo separado ahora, sin el buscador: es el número de la pestaña.
    db.select({ units: sql<number>`coalesce(sum(${PENDING}), 0)::int` }).from(stockHolds),
  ]);

  const actions = rows.length
    ? await db
        .select({ holdId: stockHoldActions.holdId, kind: stockHoldActions.kind, quantity: stockHoldActions.quantity, createdAt: stockHoldActions.createdAt, userName: users.name })
        .from(stockHoldActions)
        .leftJoin(users, eq(users.id, stockHoldActions.userId))
        .where(
          inArray(
            stockHoldActions.holdId,
            rows.map((r) => r.id),
          ),
        )
        .orderBy(asc(stockHoldActions.createdAt))
    : [];

  return {
    rows: rows.map((r) => ({
      ...r,
      pending: r.quantity - r.returnedQuantity - r.writtenOffQuantity,
      actions: actions.filter((a) => a.holdId === r.id),
    })),
    total,
    page,
    pageCount: Math.max(1, Math.ceil(total / HOLDS_PAGE_SIZE)),
    pendingUnits: summary.units,
  };
}
export type HoldRow = Awaited<ReturnType<typeof listHolds>>["rows"][number];
