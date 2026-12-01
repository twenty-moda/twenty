import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../db/client";

// El cliente de BD lee DATABASE_URL: se apunta a la BD de tests antes de importarlo.
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const { getDb, closeDb } = await import("../db/client");
const schema = await import("../db/schema");
const { getOnlineWarehouseId } = await import("./stock");
const { listHolds, resolveHold, separateGarments } = await import("./stock-holds");

let db: Db;
let online: string;
const ids = {
  category: randomUUID(),
  product: randomUUID(),
  color: randomUUID(),
  size: randomUUID(),
  size2: randomUUID(),
  variant: randomUUID(),
  other: randomUUID(),
  depot: randomUUID(),
};
const staff: { seller: string; admin: string } = { seller: "", admin: "" };

async function webStock(variantId = ids.variant) {
  const [v] = await db.select({ stock: schema.productVariants.stock }).from(schema.productVariants).where(eq(schema.productVariants.id, variantId));
  return v.stock;
}
async function kardex() {
  return db
    .select({ type: schema.stockMovements.type, quantity: schema.stockMovements.quantity, balanceAfter: schema.stockMovements.balanceAfter, userId: schema.stockMovements.userId, note: schema.stockMovements.note })
    .from(schema.stockMovements)
    .where(and(eq(schema.stockMovements.variantId, ids.variant), inArray(schema.stockMovements.type, ["separada", "vuelve_a_venta"])))
    .orderBy(asc(schema.stockMovements.createdAt));
}
const separate = (lines: { variantId: string; quantity: number }[], extra: Partial<Parameters<typeof separateGarments>[1]> = {}, userId = staff.seller) =>
  separateGarments(db, { warehouseId: online, reason: "falla", note: "Costura abierta", lines, ...extra }, userId);

beforeAll(async () => {
  db = getDb();
  await db.execute(sql`TRUNCATE order_status_history, order_items, orders, customers, product_images, product_redirects, product_variants,
    products, category_fits, categories, fits, colors, sizes CASCADE`);
  online = await getOnlineWarehouseId(db);
  await db.insert(schema.warehouses).values({ id: ids.depot, name: "Depósito de fallas", code: "TSF", isActive: false });
  await db.insert(schema.categories).values({ id: ids.category, slug: "pantalones", name: "Pantalones" });
  await db.insert(schema.colors).values({ id: ids.color, slug: "negro", name: "Negro" });
  await db.insert(schema.sizes).values([
    { id: ids.size, label: "30" },
    { id: ids.size2, label: "32" },
  ]);
  await db.insert(schema.products).values({ id: ids.product, slug: "mom-jean", name: "Mom Jean", categoryId: ids.category, status: "active" });
  for (const [key, name, role] of [["seller", "Vendedora", "vendedor"], ["admin", "Dueña", "admin"]] as const) {
    const [u] = await db
      .insert(schema.users)
      .values({ name, username: `${name.toLowerCase()}-${randomUUID().slice(0, 8)}`, role })
      .returning({ id: schema.users.id });
    staff[key] = u.id;
  }
});

beforeEach(async () => {
  await db.execute(sql`TRUNCATE stock_holds, product_variants RESTART IDENTITY CASCADE`);
  await db.insert(schema.productVariants).values([
    { id: ids.variant, productId: ids.product, sku: "TMW-FALLA", colorId: ids.color, sizeId: ids.size, priceCents: 7000, stock: 5 },
    { id: ids.other, productId: ids.product, sku: "TMW-OTRA", colorId: ids.color, sizeId: ids.size2, priceCents: 7000, stock: 1, isActive: false },
  ]);
});

afterAll(async () => {
  await db.execute(sql`TRUNCATE stock_holds, product_variants RESTART IDENTITY CASCADE`);
  await db.delete(schema.warehouses).where(eq(schema.warehouses.id, ids.depot));
  await db.delete(schema.users).where(inArray(schema.users.id, [staff.seller, staff.admin]));
  await closeDb();
});

describe("separateGarments", () => {
  it("baja el stock de la tienda, anota quién y por qué en el kardex y queda en la lista", async () => {
    // Dos lecturas de la misma prenda: una sola fila con las dos unidades.
    const result = await separate([
      { variantId: ids.variant, quantity: 1 },
      { variantId: ids.variant, quantity: 1 },
    ]);
    expect(result).toEqual({ ok: true, units: 2, productSlugs: ["mom-jean"] });
    expect(await webStock()).toBe(3);
    expect(await kardex()).toEqual([{ type: "separada", quantity: -2, balanceAfter: 3, userId: staff.seller, note: "Falla: Costura abierta" }]);

    const list = await listHolds(db, { pendingOnly: true });
    expect(list.pendingUnits).toBe(2);
    expect(list.rows.map((r) => [r.sku, r.reason, r.note, r.quantity, r.pending, r.userName])).toEqual([["TMW-FALLA", "falla", "Costura abierta", 2, 2, "Vendedora"]]);
  });

  it("si una prenda no alcanza, no separa ninguna", async () => {
    const result = await separate([
      { variantId: ids.variant, quantity: 2 },
      { variantId: ids.other, quantity: 2 },
    ]);
    expect(result).toEqual({ ok: false, message: "No alcanza el stock de TMW-OTRA en Tienda Gamarra." });
    expect([await webStock(), await webStock(ids.other)]).toEqual([5, 1]);
    expect((await listHolds(db, { pendingOnly: false })).total).toBe(0);
  });

  it("separa también una prenda apagada en la web (se vende en la tienda)", async () => {
    expect(await separate([{ variantId: ids.other, quantity: 1 }], { reason: "otro", note: "Prestada para fotos" })).toMatchObject({ ok: true, units: 1 });
    expect(await webStock(ids.other)).toBe(0);
  });

  it("no deja usar un almacén desactivado", async () => {
    expect(await separate([{ variantId: ids.variant, quantity: 1 }], { warehouseId: ids.depot })).toEqual({ ok: false, message: "Ese almacén no existe o está desactivado." });
  });
});

describe("resolveHold", () => {
  async function holdId() {
    await separate([{ variantId: ids.variant, quantity: 3 }]);
    const { rows } = await listHolds(db, { pendingOnly: true });
    return rows[0].id;
  }

  it("vuelve a la venta por partes y da de baja el resto, cada paso con su nombre", async () => {
    const id = await holdId();
    expect(await webStock()).toBe(2);

    expect(await resolveHold(db, { holdId: id, kind: "vuelve", quantity: 2 }, staff.seller)).toEqual({ ok: true, productSlugs: ["mom-jean"] });
    expect(await webStock()).toBe(4);
    let [row] = (await listHolds(db, { pendingOnly: true })).rows;
    expect([row.pending, row.returnedQuantity]).toEqual([1, 2]);

    // Dar de baja no mueve el stock: ya salió al separarla.
    expect(await resolveHold(db, { holdId: id, kind: "baja", quantity: 1 }, staff.admin)).toEqual({ ok: true, productSlugs: [] });
    expect(await webStock()).toBe(4);

    const pending = await listHolds(db, { pendingOnly: true });
    expect([pending.rows.length, pending.pendingUnits]).toEqual([0, 0]);
    [row] = (await listHolds(db, { pendingOnly: false })).rows;
    expect([row.pending, row.returnedQuantity, row.writtenOffQuantity]).toEqual([0, 2, 1]);
    expect(row.actions.map((a) => [a.kind, a.quantity, a.userName])).toEqual([
      ["vuelve", 2, "Vendedora"],
      ["baja", 1, "Dueña"],
    ]);
    expect((await kardex()).map((m) => [m.type, m.quantity, m.balanceAfter, m.userId])).toEqual([
      ["separada", -3, 2, staff.seller],
      ["vuelve_a_venta", 2, 4, staff.seller],
    ]);
  });

  it("no resuelve más unidades de las que siguen separadas", async () => {
    const id = await holdId();
    expect(await resolveHold(db, { holdId: id, kind: "vuelve", quantity: 4 }, staff.seller)).toEqual({ ok: false, message: "Solo quedan 3 unidades separadas." });
    await resolveHold(db, { holdId: id, kind: "baja", quantity: 3 }, staff.seller);
    expect(await resolveHold(db, { holdId: id, kind: "vuelve", quantity: 1 }, staff.seller)).toEqual({ ok: false, message: "Esa prenda ya no está separada. Recarga la página." });
    expect(await webStock()).toBe(2);
  });

  it("dos personas a la vez no devuelven las mismas unidades", async () => {
    const id = await holdId();
    const results = await Promise.all([
      resolveHold(db, { holdId: id, kind: "vuelve", quantity: 3 }, staff.seller),
      resolveHold(db, { holdId: id, kind: "vuelve", quantity: 3 }, staff.admin),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await webStock()).toBe(5);
  });
});
