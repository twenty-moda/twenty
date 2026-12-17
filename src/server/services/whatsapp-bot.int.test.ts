import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../db/client";
import type { BotContext, BotData } from "./whatsapp-bot";

// El cliente de BD lee DATABASE_URL: se apunta a la BD de tests antes de importarlo.
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;

/** Lo que devuelve una herramienta, para leerlo en los tests. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = Record<string, any>;

const { getDb, closeDb } = await import("../db/client");
const schema = await import("../db/schema");
const { getProductDetail, listProductCards } = await import("./catalog");
const { getSiteSettings } = await import("./content");
const shipping = await import("./shipping");
const { placeOrder } = await import("./orders");
const { runBotTool } = await import("./whatsapp-bot");

let db: Db;
let data: BotData;
/** Guardar la imagen y avisar ya tiene sus tests (payments.int.test.ts): aquí, a qué pedido va. */
const submitPaymentProof = vi.fn<BotData["submitPaymentProof"]>(async () => ({ ok: true }));
const ids = { category: randomUUID(), product: randomUUID(), color: randomUUID(), size: randomUUID(), variant: randomUUID() };
const chat: BotContext = { waId: "51999111222", name: "Ana" };

const run = (name: string, input: unknown, context = chat) => runBotTool(data, name, input, context) as Promise<Res>;

const order = (cantidad = 1) => ({
  prendas: [{ producto: "mom-jean", color: "negro", talla: "30", cantidad }],
  cliente: { nombre: "Ana Pérez", email: "ana@example.com", tipo_documento: "dni", numero_documento: "12345678" },
  entrega: { metodo: "delivery-lima", distrito: "surco", direccion: "Av. Primavera 123" },
  pago: "yape_plin",
});

beforeAll(async () => {
  db = getDb();
  await db.execute(sql`TRUNCATE order_status_history, order_items, orders, customers, promotion_products, promotions,
    product_images, product_redirects, product_variants, products, category_fits, categories, fits, colors, sizes,
    districts, shipping_methods CASCADE`);
  await db.insert(schema.categories).values({ id: ids.category, slug: "pantalones", name: "Pantalones" });
  await db.insert(schema.colors).values({ id: ids.color, slug: "negro", name: "Negro" });
  await db.insert(schema.sizes).values({ id: ids.size, label: "30" });
  await db.insert(schema.products).values({ id: ids.product, slug: "mom-jean", name: "Mom Jean", categoryId: ids.category, status: "active" });
  await db.insert(schema.productVariants).values({ id: ids.variant, productId: ids.product, sku: "TMW-BOT", colorId: ids.color, sizeId: ids.size, priceCents: 7000, stock: 3 });
  await db.insert(schema.shippingMethods).values([
    { id: randomUUID(), slug: "recojo-en-tienda", name: "Recojo en tienda", kind: "store_pickup" },
    { id: randomUUID(), slug: "delivery-lima", name: "Delivery Lima", kind: "lima_delivery", position: 1 },
  ]);
  await db.insert(schema.districts).values([{ ubigeo: "140130", name: "Santiago De Surco", province: "Lima", department: "Lima", deliveryPriceCents: 1200 }]);

  // Lo mismo que en producción, pero sin el caché de Next ni los avisos.
  data = {
    db,
    baseUrl: "https://tienda.test",
    cardConfigured: false,
    productCards: () => listProductCards(db),
    product: (slug) => getProductDetail(db, slug),
    shipping: async () => {
      const [methods, lima] = await Promise.all([shipping.listShippingMethods(db), shipping.listDeliveryDistricts(db)]);
      return { methods: methods.map(shipping.toShippingInfo), limaDistricts: lima.map((d) => ({ ubigeo: d.ubigeo, name: d.name, priceCents: d.deliveryPriceCents! })) };
    },
    districts: () => shipping.listDistrictsCompact(db),
    settings: () => getSiteSettings(db),
    agencies: async () => [],
    courierTracking: async () => null,
    async placeOrder(input) {
      const result = await placeOrder(db, input, { source: "Pedido creado por el bot de WhatsApp" });
      if (result.ok) return { ok: true, orderId: result.orderId, number: result.number, totalCents: result.totalCents };
      return { ok: false, message: "message" in result ? result.message : "Alguna prenda se agotó." };
    },
    submitPaymentProof,
  };
});

beforeEach(async () => {
  submitPaymentProof.mockClear();
  await db.execute(sql`TRUNCATE order_status_history, order_items, orders, customers CASCADE`);
  await db.update(schema.productVariants).set({ stock: 3 }).where(eq(schema.productVariants.id, ids.variant));
});

afterAll(async () => {
  await closeDb();
});

describe("bot de WhatsApp contra la base", () => {
  it("crea el pedido con el celular del chat, el delivery del distrito y el origen en el historial", async () => {
    const res = await run("crear_pedido", order());
    expect(res).toMatchObject({ total: "S/ 82", enlace_de_pago: expect.stringMatching(/^https:\/\/tienda\.test\/pedido\/[0-9a-f-]{36}$/) });

    const [row] = await db.select().from(schema.orders).where(eq(schema.orders.number, res.numero));
    expect(row).toMatchObject({ phone: "999111222", ubigeo: "140130", shippingCents: 1200, totalCents: 8200, paymentMethod: "yape_plin", status: "pendiente" });
    const history = await db.select().from(schema.orderStatusHistory).where(eq(schema.orderStatusHistory.orderId, row.id));
    expect(history.map((h) => h.note)).toEqual(["Pedido creado por el bot de WhatsApp"]);
    const [variant] = await db.select({ stock: schema.productVariants.stock }).from(schema.productVariants).where(eq(schema.productVariants.id, ids.variant));
    expect(variant.stock).toBe(2);
  });

  it("no vende más de lo que hay", async () => {
    expect((await run("crear_pedido", order(4))).error).toBeTruthy();
    expect(await db.select().from(schema.orders)).toHaveLength(0);
  });

  it("el detalle del pedido solo para el celular del pedido", async () => {
    const { numero } = await run("crear_pedido", order());
    const mine = await run("estado_pedido", { numero });
    expect(mine).toMatchObject({ numero, estado: "Esperando tu pago", total: "S/ 82", prendas: ["1 × Mom Jean Negro 30"] });
    expect(mine.enlace).toMatch(/\/pedido\//);

    const other = await run("estado_pedido", { numero }, { waId: "51988777666", name: null });
    expect(other).toMatchObject({ numero, estado: "Esperando tu pago" });
    expect(other.enlace).toBeUndefined();
    expect(other.total).toBeUndefined();

    expect((await run("estado_pedido", {})).pedidos).toEqual([expect.objectContaining({ numero, total: "S/ 82", enlace: expect.stringMatching(/\/pedido\/[0-9a-f-]{36}$/) })]);
    expect((await run("estado_pedido", {}, { waId: "51988777666", name: null })).pedidos).toEqual([]);
  });

  it("la captura del pago va al pedido solo si es de este celular", async () => {
    const { numero } = await run("crear_pedido", order());
    const captura = { mime_type: "image/jpeg", base64: Buffer.from("imagen").toString("base64") };

    const other = await run("registrar_captura_de_pago", { numero, captura }, { waId: "51988777666", name: null });
    expect(other.error).toContain("no se hizo con este celular");
    expect(submitPaymentProof).not.toHaveBeenCalled();

    const mine = await run("registrar_captura_de_pago", { numero, captura });
    expect(mine).toMatchObject({ numero, estado: "Estamos verificando tu pago" });
    const [row] = await db.select({ id: schema.orders.id }).from(schema.orders).where(eq(schema.orders.number, numero));
    expect(submitPaymentProof).toHaveBeenCalledWith(row.id, Buffer.from("imagen"));
  });
});
