import { timingSafeEqual } from "node:crypto";
import type { CheckoutFieldErrors } from "@/lib/checkout-schema";
import { culqiConfig } from "@/lib/culqi-config";
import { appUrl } from "@/lib/links";
import { getDb } from "@/server/db/client";
import type { BotData } from "@/server/services/whatsapp-bot";
import { paymentUnavailable, submitOrder } from "@/server/submit-order";
import {
  getAllDistricts,
  getCheckoutShipping,
  getCourierAgencies,
  getCourierTracking,
  getProduct,
  getProductCards,
  getSiteSettings,
} from "../../../(store)/_data";
import { allowBuyer } from "../../../(store)/_lib/request";

/**
 * Conector del bot de WhatsApp: la API de Mathyu's Solutions llama a /api/bot/tools con
 * `Authorization: Bearer <WHATSAPP_BOT_KEY>`. Sin la variable, las rutas no existen (404).
 */
export function checkBotKey(request: Request): Response | null {
  const key = process.env.WHATSAPP_BOT_KEY;
  if (!key) return new Response("No encontrado", { status: 404 });
  const given = Buffer.from(request.headers.get("authorization") ?? "");
  const want = Buffer.from(`Bearer ${key}`);
  if (given.length !== want.length || !timingSafeEqual(given, want)) return new Response("No autorizado", { status: 401 });
  return null;
}

/** Lo que leen las herramientas: el catálogo, los envíos y los ajustes salen del caché de la tienda. */
export function botData(): BotData {
  const db = getDb();
  return {
    db,
    baseUrl: appUrl(),
    cardConfigured: !!culqiConfig(),
    productCards: getProductCards,
    product: getProduct,
    shipping: getCheckoutShipping,
    districts: getAllDistricts,
    settings: getSiteSettings,
    agencies: getCourierAgencies,
    courierTracking: getCourierTracking,
    async placeOrder(input) {
      const unavailable = await paymentUnavailable(db, input.paymentMethod);
      if (unavailable) return { ok: false, message: unavailable };
      // El mismo límite por comprador del checkout (el de IP no: todas llegan desde la API).
      if (!(await allowBuyer("orderBuyer", [input.email, input.phone, input.documentNumber]))) {
        return { ok: false, message: "Este cliente hizo muchos pedidos seguidos. Que espere un rato o pásalo con una persona del equipo." };
      }
      const result = await submitOrder(db, input, { agencies: getCourierAgencies, source: "Pedido creado por el bot de WhatsApp" });
      if (!result.ok) return { ok: false, message: firstError(result.errors) };
      return { ok: true, orderId: result.orderId, number: result.number, totalCents: result.totalCents };
    },
  };
}

function firstError(errors: CheckoutFieldErrors): string {
  return Object.values(errors).find(Boolean) ?? "No se pudo crear el pedido.";
}
