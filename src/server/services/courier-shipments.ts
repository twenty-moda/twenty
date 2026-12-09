/**
 * Guías de Shalom y Olva creadas desde el panel, por la API de Mathyu's Solutions (MATHYU_API_URL + la llave de cada
 * courier, las mismas del seguimiento):
 * - Shalom: con la cuenta de Shalom Pro de TWENTY conectada en la API (`PUT /v1/shalom/pro/account`); la guía sale a
 *   nombre del titular de esa cuenta. El cliente paga el flete al recoger o TWENTY al dejar el paquete.
 * - Olva: el registro de envíos de Olva como invitado, con TWENTY como remitente (RUC o DNI de los ajustes). Desde Lima
 *   paga el cliente al recoger (solo en las tiendas propias de Olva) o TWENTY con un código de PagoEfectivo.
 *
 * Crear una guía no es idempotente en la API: un reintento sacaría otra. Por eso la fila se guarda como `creando`
 * antes de llamar (índice único por pedido: dos clics no crean dos) y, si la API no contesta, queda `sin_respuesta`
 * hasta que el equipo revise el courier y la descarte.
 */
import { and, desc, eq, isNull, lt, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Courier, CourierGuide } from "@/lib/couriers";
import { orderCourier } from "@/lib/couriers";
import {
  CREATING_STALE_MS,
  OLVA_CLOTHES_CATEGORY,
  OLVA_MAX_DECLARED_SOLES,
  SHALOM_PACKAGE_LABEL,
  SHALOM_PACKAGES,
  SHIPMENT_ORDER_STATUSES,
  SHIPMENT_PAYERS,
} from "@/lib/courier-shipments";
import type { Db } from "../db/client";
import { courierShipments, orders, settings } from "../db/schema";

// ─── Ajustes ─────────────────────────────────────────────────────────────────

const SETTINGS_KEY = "courierShipping";

const mobile = z.string().trim().regex(/^9\d{8}$/, "El celular tiene 9 dígitos y empieza con 9.");

export const olvaSenderSchema = z
  .object({
    documentType: z.enum(["ruc", "dni"]),
    document: z.string().trim(),
    /** Razón social (RUC) o nombres (DNI). */
    firstNames: z.string().trim().min(2, "Escribe la razón social o los nombres.").max(120),
    /** Apellidos (solo con DNI). */
    lastName: z.string().trim().max(120).default(""),
    phone: mobile,
    email: z.string().trim().toLowerCase().pipe(z.email("Escribe un correo válido.")),
  })
  .superRefine((s, ctx) => {
    if (s.documentType === "ruc" && !/^(10|20)\d{9}$/.test(s.document)) ctx.addIssue({ code: "custom", path: ["document"], message: "El RUC tiene 11 dígitos y empieza con 10 o 20." });
    if (s.documentType === "dni" && !/^\d{8}$/.test(s.document)) ctx.addIssue({ code: "custom", path: ["document"], message: "El DNI tiene 8 dígitos." });
    if (s.documentType === "dni" && !s.lastName) ctx.addIssue({ code: "custom", path: ["lastName"], message: "Escribe los apellidos." });
  });
export type OlvaSender = z.infer<typeof olvaSenderSchema>;

export const courierShippingSettingsSchema = z.object({
  /** Agencia de Shalom donde TWENTY deja los paquetes (`code` de la API = `ter_id`). */
  shalomOrigin: z.object({ code: z.string().regex(/^\d{1,6}$/), name: z.string() }).nullable().default(null),
  /** Sede de Olva desde donde se envía (id de `GET /olva/shipments/origins`). */
  olvaOrigin: z.object({ id: z.string().regex(/^\d{1,6}$/), name: z.string() }).nullable().default(null),
  olvaSender: olvaSenderSchema.nullable().default(null),
});
export type CourierShippingSettings = z.infer<typeof courierShippingSettingsSchema>;

/** Ajustes de las guías; uno mal guardado cuenta como no puesto. */
export async function getCourierShippingSettings(db: Db): Promise<CourierShippingSettings> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, SETTINGS_KEY)).limit(1);
  const raw = (row?.value ?? {}) as Record<string, unknown>;
  const result = courierShippingSettingsSchema.parse({});
  for (const key of Object.keys(courierShippingSettingsSchema.shape) as (keyof CourierShippingSettings)[]) {
    const one = courierShippingSettingsSchema.shape[key].safeParse(raw[key]);
    if (one.success) (result as Record<string, unknown>)[key] = one.data;
  }
  return result;
}

export async function saveCourierShippingSettings(db: Db, value: CourierShippingSettings): Promise<void> {
  const parsed = courierShippingSettingsSchema.parse(value);
  await db
    .insert(settings)
    .values({ key: SETTINGS_KEY, value: parsed })
    .onConflictDoUpdate({ target: settings.key, set: { value: parsed, updatedAt: new Date() } });
}

// ─── API ─────────────────────────────────────────────────────────────────────

/** Remitente de la cuenta de Shalom Pro (titular), como lo devuelve la API. */
export type ShalomProAccount = { email: string; sender: { name: string; paternalSurname: string; maternalSurname: string; document: string; documentType: string | null; phone: string | null } | null };
export type ShalomOrigin = { code: string; name: string; address: string; district: string; province: string };
export type OlvaOrigin = { id: string; name: string; address: string; district: string; province: string; department: string; payments: string[] };

/**
 * Respuesta de una creación. `definite`: la API rechazó el pedido antes de crear nada (datos, cuenta, cupo); si no,
 * no se sabe si el courier la registró (corte, 5xx).
 */
export type ApiResult<T> = { ok: true; data: T } | { ok: false; definite: boolean; status: number; message: string };

/** Lo que devuelve `POST /v1/shalom/shipments` y nos importa. */
type ShalomShipmentResponse = { orderNumber?: string; orderCode?: string | null; securityCode?: string; oseId?: string; price?: number | null; series?: string | null };
/** Lo que devuelve `POST /v1/olva/shipments` y nos importa. */
type OlvaShipmentResponse = {
  orderNumber?: string | null;
  tracking?: { orderNumber: string; orderCode: string } | null;
  cartId?: string;
  total?: number | null;
  pin?: string | null;
  pagoEfectivo?: { cip: string | null; url: string | null } | null;
};

export type ShalomShipmentRequest = {
  origin: string;
  destination: string;
  package: (typeof SHALOM_PACKAGES)[number];
  weightKg?: number;
  lengthCm?: number;
  widthCm?: number;
  heightCm?: number;
  quantity: 1;
  payer: "sender" | "recipient";
  recipient: { document: string; name: string; paternalSurname?: string; maternalSurname?: string; phone: string };
  declaration: "clothes";
};
export type OlvaShipmentRequest = {
  origin: string;
  payment: "destination" | "pagoefectivo";
  sender: { documentType: "ruc" | "dni"; document: string; firstNames: string; lastName?: string; phone: string; email: string };
  recipient: { documentType: "dni" | "ce" | "ruc" | "passport"; document: string; firstNames: string; lastName?: string; phone: string; email?: string };
  destination: { type: "store"; officeId: string };
  package: { weightKg: number; lengthCm: number; widthCm: number; heightCm: number; categoryId: number; declaredValue: number; fragile: false; insurance: false };
};

export type ShipmentsApi = {
  shalomAccount(): Promise<ShalomProAccount | null>;
  connectShalom(email: string, password: string): Promise<ApiResult<ShalomProAccount>>;
  shalomOrigins(): Promise<ShalomOrigin[]>;
  olvaOrigins(): Promise<OlvaOrigin[]>;
  createShalom(body: ShalomShipmentRequest): Promise<ApiResult<ShalomShipmentResponse>>;
  createOlva(body: OlvaShipmentRequest): Promise<ApiResult<OlvaShipmentResponse>>;
  /** Rótulo (Shalom y Olva) o ticket (Shalom) en PDF. */
  document(courier: Courier, externalId: string, kind: "label" | "ticket"): Promise<Response>;
};

export class ShipmentsApiError extends Error {}

/** Códigos con los que la API no hizo nada: datos inválidos, sin cuenta, sin permiso, cupo o límite por minuto. */
const DEFINITE = new Set([400, 401, 403, 404, 409, 422, 429]);
/** Crear resuelve captchas y varios pasos en el courier: hasta casi dos minutos. */
const CREATE_TIMEOUT_MS = 110_000;

const messageOf = (body: unknown, status: number) => {
  const m = (body as { message?: unknown } | null)?.message;
  return typeof m === "string" && m.trim() ? m.trim() : Array.isArray(m) ? m.join("; ") : `La API respondió ${status}.`;
};
const str = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());

export function shipmentsApi(baseUrl: string, keys: Partial<Record<Courier, string>>, fetchImpl: typeof fetch = fetch): ShipmentsApi {
  const api = baseUrl.replace(/\/+$/, "");
  const keyOf = (courier: Courier) => {
    const key = keys[courier];
    if (!key) throw new ShipmentsApiError(`Falta la llave de ${courier} de la API.`);
    return key;
  };
  const request = (courier: Courier, path: string, init: RequestInit = {}, timeoutMs = 30_000) =>
    fetchImpl(`${api}${path}`, {
      ...init,
      headers: { "x-api-key": keyOf(courier), ...(init.body ? { "Content-Type": "application/json" } : {}) },
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
  const json = async (courier: Courier, path: string, init?: RequestInit, timeoutMs?: number) => {
    const res = await request(courier, path, init, timeoutMs);
    return { status: res.status, body: (await res.json().catch(() => null)) as unknown };
  };
  /** Crear: lo que no es una respuesta clara de la API queda como incierto. */
  const create = async <T>(courier: Courier, path: string, body: unknown): Promise<ApiResult<T>> => {
    try {
      const res = await json(courier, path, { method: "POST", body: JSON.stringify(body) }, CREATE_TIMEOUT_MS);
      if (res.status === 200 || res.status === 201) return { ok: true, data: res.body as T };
      return { ok: false, definite: DEFINITE.has(res.status), status: res.status, message: messageOf(res.body, res.status) };
    } catch (error) {
      const timeout = error instanceof Error && error.name === "TimeoutError";
      return { ok: false, definite: false, status: 0, message: timeout ? "La API no respondió a tiempo." : "No se pudo hablar con la API." };
    }
  };
  const account = (body: unknown): ShalomProAccount => {
    const b = body as { email?: unknown; sender?: ShalomProAccount["sender"] };
    return { email: str(b.email), sender: b.sender ?? null };
  };

  return {
    async shalomAccount() {
      const res = await json("shalom", "/shalom/pro/account");
      if (res.status === 404) return null;
      if (res.status !== 200) throw new ShipmentsApiError(messageOf(res.body, res.status));
      return account(res.body);
    },
    async connectShalom(email, password) {
      try {
        const res = await json("shalom", "/shalom/pro/account", { method: "PUT", body: JSON.stringify({ email, password }) }, 120_000);
        if (res.status === 200) return { ok: true, data: account(res.body) };
        return { ok: false, definite: true, status: res.status, message: messageOf(res.body, res.status) };
      } catch {
        return { ok: false, definite: true, status: 0, message: "La API no respondió. Inténtalo otra vez en un rato." };
      }
    },
    async shalomOrigins() {
      const res = await json("shalom", "/shalom/agencies");
      if (res.status !== 200 || !Array.isArray(res.body)) throw new ShipmentsApiError(messageOf(res.body, res.status));
      return (res.body as Record<string, unknown>[])
        .filter((a) => a.sendsShipments !== false && /^(LIMA|CALLAO)$/i.test(str(a.department)))
        .map((a) => ({ code: str(a.code), name: str(a.name), address: str(a.address), district: str(a.district), province: str(a.province) }))
        .filter((a) => /^\d{1,6}$/.test(a.code))
        .sort((a, b) => a.district.localeCompare(b.district, "es") || a.name.localeCompare(b.name, "es"));
    },
    async olvaOrigins() {
      const res = await json("olva", "/olva/shipments/origins");
      if (res.status !== 200 || !Array.isArray(res.body)) throw new ShipmentsApiError(messageOf(res.body, res.status));
      return (res.body as Record<string, unknown>[]).map((o) => ({
        id: str(o.id),
        name: str(o.name),
        address: str(o.address),
        district: str(o.district),
        province: str(o.province),
        department: str(o.department),
        payments: Array.isArray(o.payments) ? o.payments.map(String) : [],
      }));
    },
    createShalom: (body) => create("shalom", "/shalom/shipments", body),
    createOlva: (body) => create("olva", "/olva/shipments", body),
    document(courier, externalId, kind) {
      const path = courier === "shalom" ? `/shalom/shipments/${encodeURIComponent(externalId)}/${kind}` : `/olva/shipments/${encodeURIComponent(externalId)}/label`;
      return request(courier, path, {}, 60_000);
    },
  };
}

/** Con la URL y al menos una llave de courier; sin ellas, el panel no ofrece crear guías. */
export function shipmentsApiFromEnv(): ShipmentsApi | null {
  const url = process.env.MATHYU_API_URL;
  const keys = { shalom: process.env.MATHYU_SHALOM_API_KEY, olva: process.env.MATHYU_OLVA_API_KEY };
  return url && (keys.shalom || keys.olva) ? shipmentsApi(url, keys) : null;
}

// ─── Guías ───────────────────────────────────────────────────────────────────

export type CourierShipment = typeof courierShipments.$inferSelect;

/** La guía vigente del pedido (no descartada). Una `creando` vieja se muestra como sin respuesta. */
export async function getCourierShipment(db: Db, orderId: string, now = new Date()): Promise<CourierShipment | null> {
  const [row] = await db
    .select()
    .from(courierShipments)
    .where(and(eq(courierShipments.orderId, orderId), ne(courierShipments.status, "descartada")))
    .orderBy(desc(courierShipments.createdAt))
    .limit(1);
  if (row?.status === "creando" && now.getTime() - row.createdAt.getTime() > CREATING_STALE_MS) return { ...row, status: "sin_respuesta" };
  return row ?? null;
}

const recipientName = z.string().trim().max(120);
const dimension = (max: number) => z.coerce.number().positive("Tiene que ser mayor que 0.").max(max);

/** Lo que manda el formulario del pedido. El origen y el remitente salen de los ajustes. */
export const shipmentInputSchema = z.discriminatedUnion("courier", [
  z.object({
    courier: z.literal("shalom"),
    destination: z.object({ code: z.string().trim().regex(/^\d{1,6}$/, "Elige la agencia de destino."), name: z.string().trim().max(300) }),
    recipient: z.object({
      document: z.string().trim().regex(/^\d{8,12}$/, "El documento tiene de 8 a 12 dígitos (DNI, CE, RUC o pasaporte)."),
      names: recipientName.min(1, "Escribe los nombres."),
      paternal: recipientName,
      maternal: recipientName,
      phone: mobile,
    }),
    package: z.enum(SHALOM_PACKAGES),
    weightKg: dimension(500).optional(),
    lengthCm: dimension(150).optional(),
    widthCm: dimension(150).optional(),
    heightCm: dimension(150).optional(),
    payer: z.enum(SHIPMENT_PAYERS),
  }),
  z.object({
    courier: z.literal("olva"),
    destination: z.object({ code: z.string().trim().regex(/^\d{1,8}$/, "Elige la tienda de Olva de destino."), name: z.string().trim().max(300) }),
    recipient: z.object({
      documentType: z.enum(["dni", "ce", "ruc", "passport"]),
      document: z.string().trim().regex(/^[A-Za-z0-9]{8,12}$/, "El documento tiene de 8 a 12 caracteres."),
      names: recipientName.min(1, "Escribe los nombres."),
      lastName: recipientName,
      phone: mobile,
      email: z.union([z.literal(""), z.string().trim().toLowerCase().pipe(z.email("Revisa el correo."))]).optional(),
    }),
    weightKg: dimension(200),
    lengthCm: dimension(300),
    widthCm: dimension(300),
    heightCm: dimension(300),
    declaredValue: z.coerce.number().min(0).max(OLVA_MAX_DECLARED_SOLES, `El valor declarado va hasta S/ ${OLVA_MAX_DECLARED_SOLES}.`),
    payer: z.enum(SHIPMENT_PAYERS),
  }),
]);
export type ShipmentInput = z.infer<typeof shipmentInputSchema>;

export type CreateShipmentResult =
  | { ok: true; courier: Courier; shipment: CourierShipment; guide: CourierGuide | null; previous: CourierGuide | null }
  | { ok: false; message: string; uncertain?: boolean };

const fmtNumber = (n: number) => String(Math.round(n * 100) / 100);

/** Petición a la API y lo que queda escrito en la guía (para mostrar). */
function buildRequest(input: ShipmentInput, cfg: CourierShippingSettings, email: string) {
  if (input.courier === "shalom") {
    const origin = cfg.shalomOrigin!;
    const custom = input.package === "custom";
    const body: ShalomShipmentRequest = {
      origin: origin.code,
      destination: input.destination.code,
      package: input.package,
      ...(custom ? { weightKg: input.weightKg, lengthCm: input.lengthCm, widthCm: input.widthCm, heightCm: input.heightCm } : {}),
      quantity: 1,
      payer: input.payer === "cliente" ? "recipient" : "sender",
      recipient: {
        document: input.recipient.document,
        name: input.recipient.names,
        paternalSurname: input.recipient.paternal || undefined,
        maternalSurname: input.recipient.maternal || undefined,
        phone: input.recipient.phone,
      },
      // TWENTY envía ropa; la API solo la manda si Shalom la pide (entre personas sin RUC).
      declaration: "clothes",
    };
    const size = custom
      ? [input.weightKg ? `${fmtNumber(input.weightKg)} kg` : null, input.lengthCm && input.widthCm && input.heightCm ? `${input.lengthCm} × ${input.widthCm} × ${input.heightCm} cm` : null]
          .filter(Boolean)
          .join(" · ")
      : SHALOM_PACKAGE_LABEL[input.package];
    return { body, details: { origin: origin.name, destination: input.destination.name, package: size } };
  }
  const origin = cfg.olvaOrigin!;
  const sender = cfg.olvaSender!;
  const payment = input.payer === "cliente" ? "destination" : "pagoefectivo";
  const body: OlvaShipmentRequest = {
    origin: origin.id,
    payment,
    sender: {
      documentType: sender.documentType,
      document: sender.document,
      firstNames: sender.firstNames,
      ...(sender.documentType === "dni" ? { lastName: sender.lastName } : {}),
      phone: sender.phone,
      email: sender.email,
    },
    recipient: {
      documentType: input.recipient.documentType,
      document: input.recipient.document,
      firstNames: input.recipient.names,
      ...(input.recipient.documentType === "ruc" ? {} : { lastName: input.recipient.lastName }),
      phone: input.recipient.phone,
      // Olva solo acepta el correo del destinatario cuando paga él.
      ...(payment === "destination" && (input.recipient.email || email) ? { email: input.recipient.email || email } : {}),
    },
    destination: { type: "store", officeId: input.destination.code },
    package: {
      weightKg: input.weightKg,
      lengthCm: input.lengthCm,
      widthCm: input.widthCm,
      heightCm: input.heightCm,
      categoryId: OLVA_CLOTHES_CATEGORY,
      declaredValue: input.declaredValue,
      fragile: false,
      insurance: false,
    },
  };
  return {
    body,
    details: {
      origin: origin.name,
      destination: input.destination.name,
      package: `${fmtNumber(input.weightKg)} kg · ${input.lengthCm} × ${input.widthCm} × ${input.heightCm} cm · valor S/ ${fmtNumber(input.declaredValue)}`,
    },
  };
}

/** Mensaje de la API en palabras del panel. */
function friendlyMessage(courier: Courier, message: string): string {
  if (courier === "olva" && /no recibe envíos desde .* payment "destination"/i.test(message)) {
    return "Esa tienda de Olva no acepta que el cliente pague al recoger desde tu sede: elige «TWENTY paga con PagoEfectivo» u otra tienda.";
  }
  if (courier === "shalom" && /conecta tu cuenta de Shalom Pro/i.test(message)) return "Falta conectar la cuenta de Shalom Pro de TWENTY en Envíos.";
  return message;
}

/**
 * Crea la guía del pedido en el courier. Si sale con su número, queda como guía del pedido (seguimiento y clave para
 * recoger) salvo que el equipo ya hubiera anotado otra.
 */
export async function createCourierShipment(
  db: Db,
  api: ShipmentsApi,
  { orderId, input, userId }: { orderId: string; input: ShipmentInput; userId: string | null },
): Promise<CreateShipmentResult> {
  const [order] = await db
    .select({
      status: orders.status,
      shippingKind: orders.shippingKind,
      shippingMethodName: orders.shippingMethodName,
      trackingNumber: orders.trackingNumber,
      email: orders.email,
    })
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1);
  if (!order) return { ok: false, message: "No encontramos el pedido." };
  if (orderCourier(order) !== input.courier) return { ok: false, message: "Este pedido no va por ese courier." };
  if (!(SHIPMENT_ORDER_STATUSES as readonly string[]).includes(order.status)) return { ok: false, message: "La guía se crea con el pedido pagado y antes de entregarlo." };
  if (order.trackingNumber) return { ok: false, message: `Este pedido ya tiene la guía ${order.trackingNumber}. Bórrala abajo si quieres crear otra.` };

  const cfg = await getCourierShippingSettings(db);
  if (input.courier === "shalom" && !cfg.shalomOrigin) return { ok: false, message: "Elige en Envíos la agencia de Shalom donde dejas los paquetes." };
  if (input.courier === "olva" && (!cfg.olvaOrigin || !cfg.olvaSender)) return { ok: false, message: "Completa en Envíos la sede de Olva y los datos del remitente." };
  const { body, details } = buildRequest(input, cfg, order.email);

  // Las `creando` que quedaron colgadas (la función se cortó) dejan de bloquear como tales: pasan a sin respuesta.
  await db
    .update(courierShipments)
    .set({ status: "sin_respuesta", error: "Se cortó antes de saber si el courier la registró." })
    .where(and(eq(courierShipments.orderId, orderId), eq(courierShipments.status, "creando"), lt(courierShipments.createdAt, new Date(Date.now() - CREATING_STALE_MS))));

  let id: string;
  try {
    const [row] = await db
      .insert(courierShipments)
      .values({ orderId, courier: input.courier, status: "creando", payer: input.payer, details, createdBy: userId })
      .returning({ id: courierShipments.id });
    id = row.id;
  } catch (error) {
    if ((error as { code?: string; cause?: { code?: string } }).code === "23505" || (error as { cause?: { code?: string } }).cause?.code === "23505") {
      return { ok: false, message: "Este pedido ya tiene una guía (o alguien la está creando ahora). Recarga la página." };
    }
    throw error;
  }

  const result = input.courier === "shalom" ? await api.createShalom(body as ShalomShipmentRequest) : await api.createOlva(body as OlvaShipmentRequest);

  if (!result.ok) {
    if (result.definite) {
      await db.delete(courierShipments).where(eq(courierShipments.id, id));
      return { ok: false, message: friendlyMessage(input.courier, result.message) };
    }
    await db.update(courierShipments).set({ status: "sin_respuesta", error: result.message }).where(eq(courierShipments.id, id));
    return { ok: false, uncertain: true, message: `${result.message} No sabemos si la guía se creó.` };
  }

  const saved =
    input.courier === "shalom"
      ? (() => {
          const d = result.data as ShalomShipmentResponse;
          return {
            externalId: str(d.oseId) || null,
            guideNumber: str(d.orderNumber) || null,
            guideCode: str(d.orderCode).toUpperCase() || null,
            registrationNumber: null,
            pickupKey: str(d.securityCode) || null,
            priceCents: typeof d.price === "number" ? Math.round(d.price * 100) : null,
            paymentCode: null,
            paymentUrl: null,
          };
        })()
      : (() => {
          const d = result.data as OlvaShipmentResponse;
          return {
            externalId: str(d.cartId) || null,
            guideNumber: str(d.tracking?.orderNumber) || null,
            guideCode: str(d.tracking?.orderCode) || null,
            registrationNumber: str(d.orderNumber) || null,
            pickupKey: str(d.pin) || null,
            priceCents: typeof d.total === "number" ? Math.round(d.total * 100) : null,
            paymentCode: str(d.pagoEfectivo?.cip) || null,
            paymentUrl: str(d.pagoEfectivo?.url) || null,
          };
        })();
  const guide = saved.guideNumber && saved.guideCode ? { number: saved.guideNumber, code: saved.guideCode } : null;

  const shipment = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(courierShipments)
      .set({ ...saved, status: "creada", error: null })
      .where(eq(courierShipments.id, id))
      .returning();
    // La guía y la clave pasan al pedido si nadie anotó otra mientras tanto.
    await tx
      .update(orders)
      .set({
        ...(guide ? { trackingNumber: guide.number, trackingCode: guide.code } : {}),
        pickupKey: saved.pickupKey,
        updatedAt: new Date(),
      })
      .where(and(eq(orders.id, orderId), guide ? isNull(orders.trackingNumber) : sql`true`));
    return row;
  });
  return { ok: true, courier: input.courier, shipment, guide, previous: null };
}

/**
 * La API no contestó y el equipo revisó el courier: la guía no se creó (o ya la anotó a mano). Libera el pedido para
 * volver a intentar. Solo las `sin_respuesta` (o `creando` colgadas).
 */
export async function discardCourierShipment(db: Db, orderId: string, shipmentId: string, now = new Date()): Promise<boolean> {
  const rows = await db
    .update(courierShipments)
    .set({ status: "descartada" })
    .where(
      and(
        eq(courierShipments.id, shipmentId),
        eq(courierShipments.orderId, orderId),
        or(
          eq(courierShipments.status, "sin_respuesta"),
          and(eq(courierShipments.status, "creando"), lt(courierShipments.createdAt, new Date(now.getTime() - CREATING_STALE_MS))),
        ),
      ),
    )
    .returning({ id: courierShipments.id });
  return rows.length > 0;
}

/** La guía creada del pedido con la que se pide el PDF (rótulo o ticket). */
export async function getShipmentDocumentRef(db: Db, orderNumber: number): Promise<{ courier: Courier; externalId: string } | null> {
  const [row] = await db
    .select({ courier: courierShipments.courier, externalId: courierShipments.externalId })
    .from(courierShipments)
    .innerJoin(orders, eq(orders.id, courierShipments.orderId))
    .where(and(eq(orders.number, orderNumber), eq(courierShipments.status, "creada")))
    .orderBy(desc(courierShipments.createdAt))
    .limit(1);
  return row?.externalId ? { courier: row.courier, externalId: row.externalId } : null;
}
