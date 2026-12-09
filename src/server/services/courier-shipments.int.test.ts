import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../db/client";

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const { getDb, closeDb } = await import("../db/client");
const schema = await import("../db/schema");
const { setOrderTracking } = await import("./orders");
const { createCourierShipment, discardCourierShipment, getCourierShipment, getShipmentDocumentRef, saveCourierShippingSettings } = await import("./courier-shipments");
type ShipmentsApi = import("./courier-shipments").ShipmentsApi;
type ShipmentInput = import("./courier-shipments").ShipmentInput;

let db: Db;

/** API falsa: `create` decide la respuesta; cuenta las llamadas (un reintento no debe llamar dos veces). */
function fakeApi(create: () => ReturnType<ShipmentsApi["createShalom"]>) {
  const calls: unknown[] = [];
  const api: ShipmentsApi = {
    shalomAccount: async () => null,
    connectShalom: async () => ({ ok: false, definite: true, status: 400, message: "no" }),
    shalomOrigins: async () => [],
    olvaOrigins: async () => [],
    createShalom: async (body) => {
      calls.push(body);
      return create();
    },
    createOlva: async (body) => {
      calls.push(body);
      return create();
    },
    document: async () => new Response(null, { status: 404 }),
  };
  return { api, calls };
}
const created = () => fakeApi(async () => ({ ok: true, data: { orderNumber: "106230590", orderCode: "w7kw", securityCode: "4821", oseId: "998877", price: 12.5 } }));

const shalomInput: ShipmentInput = {
  courier: "shalom",
  destination: { code: "220", name: "Arequipa Centro" },
  recipient: { document: "45678912", names: "Ana", paternal: "Díaz", maternal: "Ruiz", phone: "987654321" },
  package: "xs",
  payer: "cliente",
};

/** Pedido por Shalom, pagado y con la agencia de la lista. */
async function shalomOrder(status: "pagado" | "pendiente" | "entregado" = "pagado") {
  const [customer] = await db.insert(schema.customers).values({ name: "Ana Díaz Ruiz", email: `${randomUUID()}@example.com`, phone: "987654321" }).returning();
  const [order] = await db
    .insert(schema.orders)
    .values({
      customerId: customer.id,
      status,
      customerName: "Ana Díaz Ruiz",
      email: customer.email,
      phone: "987654321",
      documentType: "dni",
      documentNumber: "45678912",
      shippingMethodName: "Envío Shalom",
      shippingKind: "agency",
      paymentOnDelivery: true,
      agencyId: "220",
      agencyName: "Arequipa Centro",
      paymentMethod: "yape_plin",
      subtotalCents: 8000,
      totalCents: 8000,
    })
    .returning();
  return order;
}

beforeAll(async () => {
  db = getDb();
});

beforeEach(async () => {
  await db.execute(sql`TRUNCATE courier_shipments, order_status_history, order_items, orders, customers CASCADE`);
  await saveCourierShippingSettings(db, { shalomOrigin: { code: "5", name: "Jr. Luna Pizarro" }, olvaOrigin: null, olvaSender: null });
});

afterAll(async () => {
  await db.delete(schema.settings).where(eq(schema.settings.key, "courierShipping"));
  await closeDb();
});

describe("guías de Shalom y Olva desde el panel", () => {
  it("crea la guía: queda en el pedido con su clave para recoger, y se pide el rótulo por su ose_id", async () => {
    const order = await shalomOrder();
    const { api, calls } = created();
    const result = await createCourierShipment(db, api, { orderId: order.id, input: shalomInput, userId: null });
    expect(result).toMatchObject({ ok: true, courier: "shalom", guide: { number: "106230590", code: "W7KW" } });
    expect(calls[0]).toMatchObject({
      origin: "5",
      destination: "220",
      package: "xs",
      payer: "recipient",
      declaration: "clothes",
      recipient: { document: "45678912", name: "Ana", paternalSurname: "Díaz", maternalSurname: "Ruiz" },
    });
    expect(await getCourierShipment(db, order.id)).toMatchObject({
      status: "creada",
      externalId: "998877",
      pickupKey: "4821",
      priceCents: 1250,
      payer: "cliente",
      details: { origin: "Jr. Luna Pizarro", destination: "Arequipa Centro", package: "Caja paquete XS" },
    });
    const [saved] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
    expect(saved).toMatchObject({ trackingNumber: "106230590", trackingCode: "W7KW", pickupKey: "4821" });
    expect(await getShipmentDocumentRef(db, order.number)).toEqual({ courier: "shalom", externalId: "998877" });

    // Otra guía para el mismo pedido no sale (ya tiene).
    expect(await createCourierShipment(db, api, { orderId: order.id, input: shalomInput, userId: null })).toMatchObject({ ok: false });
    expect(calls).toHaveLength(1);

    // Si el equipo cambia la guía, la clave (de la guía anterior) se borra; si vuelve a guardar la misma, no.
    await setOrderTracking(db, order.id, { number: "106230590", code: "W7KW" });
    expect((await db.select().from(schema.orders).where(eq(schema.orders.id, order.id)))[0].pickupKey).toBe("4821");
    await setOrderTracking(db, order.id, { number: "106999999", code: "AB12" });
    expect((await db.select().from(schema.orders).where(eq(schema.orders.id, order.id)))[0].pickupKey).toBeNull();
  });

  it("dos clics a la vez: una sola llamada a la API", async () => {
    const order = await shalomOrder();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { api, calls } = fakeApi(async () => {
      await gate;
      return { ok: true, data: { orderNumber: "106230590", orderCode: "W7KW", securityCode: "4821", oseId: "998877" } };
    });
    const first = createCourierShipment(db, api, { orderId: order.id, input: shalomInput, userId: null });
    await new Promise((r) => setTimeout(r, 100));
    const second = await createCourierShipment(db, api, { orderId: order.id, input: shalomInput, userId: null });
    release();
    expect(second).toMatchObject({ ok: false, message: expect.stringContaining("ya tiene una guía") });
    expect(await first).toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);
  });

  it("si la API la rechaza no queda nada y se puede corregir y volver a intentar", async () => {
    const order = await shalomOrder();
    const rejected = fakeApi(async () => ({ ok: false, definite: true, status: 404, message: "Primero conecta tu cuenta de Shalom Pro: PUT /v1/shalom/pro/account …" }));
    expect(await createCourierShipment(db, rejected.api, { orderId: order.id, input: shalomInput, userId: null })).toEqual({
      ok: false,
      message: "Falta conectar la cuenta de Shalom Pro de TWENTY en Envíos.",
    });
    expect(await getCourierShipment(db, order.id)).toBeNull();
    expect(await createCourierShipment(db, created().api, { orderId: order.id, input: shalomInput, userId: null })).toMatchObject({ ok: true });
  });

  it("si la API no contesta queda la duda: no se reintenta solo, el equipo revisa y la descarta", async () => {
    const order = await shalomOrder();
    const down = fakeApi(async () => ({ ok: false, definite: false, status: 0, message: "La API no respondió a tiempo." }));
    expect(await createCourierShipment(db, down.api, { orderId: order.id, input: shalomInput, userId: null })).toMatchObject({ ok: false, uncertain: true });
    const pending = await getCourierShipment(db, order.id);
    expect(pending).toMatchObject({ status: "sin_respuesta", error: "La API no respondió a tiempo." });

    // Mientras tanto no sale otra.
    const retry = created();
    expect(await createCourierShipment(db, retry.api, { orderId: order.id, input: shalomInput, userId: null })).toMatchObject({ ok: false });
    expect(retry.calls).toHaveLength(0);

    expect(await discardCourierShipment(db, order.id, pending!.id)).toBe(true);
    expect(await discardCourierShipment(db, order.id, pending!.id)).toBe(false);
    expect(await createCourierShipment(db, retry.api, { orderId: order.id, input: shalomInput, userId: null })).toMatchObject({ ok: true });
  });

  it("una creando colgada (la función se cortó) se muestra como sin respuesta y se puede descartar", async () => {
    const order = await shalomOrder();
    const [row] = await db
      .insert(schema.courierShipments)
      .values({ orderId: order.id, courier: "shalom", status: "creando", payer: "cliente", createdAt: new Date(Date.now() - 10 * 60_000) })
      .returning();
    expect(await getCourierShipment(db, order.id)).toMatchObject({ status: "sin_respuesta" });
    expect(await discardCourierShipment(db, order.id, row.id)).toBe(true);
  });

  it("no se crea sin pagar, ya entregado, con guía anotada, por otro courier ni sin la agencia de origen", async () => {
    const { api, calls } = created();
    const unpaid = await shalomOrder("pendiente");
    expect(await createCourierShipment(db, api, { orderId: unpaid.id, input: shalomInput, userId: null })).toMatchObject({ ok: false });
    const delivered = await shalomOrder("entregado");
    expect(await createCourierShipment(db, api, { orderId: delivered.id, input: shalomInput, userId: null })).toMatchObject({ ok: false });
    const withGuide = await shalomOrder();
    await setOrderTracking(db, withGuide.id, { number: "106000000", code: "ZZ11" });
    expect(await createCourierShipment(db, api, { orderId: withGuide.id, input: shalomInput, userId: null })).toMatchObject({
      ok: false,
      message: expect.stringContaining("ya tiene la guía 106000000"),
    });
    const paid = await shalomOrder();
    expect(
      await createCourierShipment(db, api, {
        orderId: paid.id,
        input: { courier: "olva", destination: { code: "500", name: "x" }, recipient: { documentType: "dni", document: "45678912", names: "Ana", lastName: "Díaz", phone: "987654321" }, weightKg: 1, lengthCm: 30, widthCm: 20, heightCm: 10, declaredValue: 80, payer: "cliente" },
        userId: null,
      }),
    ).toMatchObject({ ok: false, message: "Este pedido no va por ese courier." });
    await saveCourierShippingSettings(db, { shalomOrigin: null, olvaOrigin: null, olvaSender: null });
    expect(await createCourierShipment(db, api, { orderId: paid.id, input: shalomInput, userId: null })).toMatchObject({ ok: false, message: expect.stringContaining("Envíos") });
    expect(calls).toHaveLength(0);
  });

  it("Olva: remitente de los ajustes, pago en destino con el correo del cliente; el PIN queda aunque el tracking llegue después", async () => {
    await saveCourierShippingSettings(db, {
      shalomOrigin: null,
      olvaOrigin: { id: "43", name: "LIMA" },
      olvaSender: { documentType: "ruc", document: "20612934020", firstNames: "MULTIVENTA PERUANO S.A.C.", lastName: "", phone: "966126126", email: "ventas@example.com" },
    });
    const order = await shalomOrder();
    await db.update(schema.orders).set({ shippingMethodName: "Envío Olva", agencyId: "500" }).where(eq(schema.orders.id, order.id));
    const { api, calls } = fakeApi(async () => ({ ok: true, data: { cartId: "cart-1", orderNumber: "PV-778", tracking: null, total: 14.9, pin: "5821" } as never }));
    const result = await createCourierShipment(db, api, {
      orderId: order.id,
      input: { courier: "olva", destination: { code: "500", name: "Tienda Arequipa" }, recipient: { documentType: "dni", document: "45678912", names: "Ana", lastName: "Díaz Ruiz", phone: "987654321", email: "" }, weightKg: 1, lengthCm: 30, widthCm: 20, heightCm: 10, declaredValue: 80, payer: "cliente" },
      userId: null,
    });
    expect(result).toMatchObject({ ok: true, guide: null });
    expect(calls[0]).toMatchObject({
      origin: "43",
      payment: "destination",
      sender: { documentType: "ruc", document: "20612934020", firstNames: "MULTIVENTA PERUANO S.A.C." },
      recipient: { documentType: "dni", lastName: "Díaz Ruiz", email: order.email },
      destination: { type: "store", officeId: "500" },
      package: { weightKg: 1, categoryId: 227, declaredValue: 80 },
    });
    expect((calls[0] as { sender: object }).sender).not.toHaveProperty("lastName");
    expect(await getCourierShipment(db, order.id)).toMatchObject({ status: "creada", registrationNumber: "PV-778", pickupKey: "5821", priceCents: 1490, guideNumber: null });

    // El equipo anota el tracking del rótulo: la clave sigue.
    await setOrderTracking(db, order.id, { number: "3123602", code: "26" });
    expect((await db.select().from(schema.orders).where(eq(schema.orders.id, order.id)))[0]).toMatchObject({ trackingNumber: "3123602", pickupKey: "5821" });
  });
});
