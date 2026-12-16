import { revalidateTag } from "next/cache";
import { cacheTags } from "@/lib/cache-tags";
import type { CheckoutFieldErrors, CheckoutInput } from "@/lib/checkout-schema";
import { culqiConfig } from "@/lib/culqi-config";
import { agencyLabel, methodCourier, type Courier, type CourierAgency } from "@/lib/couriers";
import type { ShippingKind } from "@/lib/shipping";
import type { Db } from "./db/client";
import { notifyAfterResponse } from "./order-events";
import { getSiteSettings } from "./services/content";
import { resolveAgency } from "./services/couriers";
import { expireUnpaidOrders, placeOrder } from "./services/orders";

export type SubmitOrderResult =
  | { ok: true; orderId: string; number: number; totalCents: number; shippingKind: ShippingKind; input: CheckoutInput }
  | { ok: false; errors: CheckoutFieldErrors; outOfStock?: string[] };

/** La forma de pago elegida no se ofrece ahora (Culqi sin llaves o apagado, Yape/Plin con QR apagado). */
export async function paymentUnavailable(db: Db, method: CheckoutInput["paymentMethod"]): Promise<string | null> {
  const { payments } = await getSiteSettings(db);
  if (method === "tarjeta" && !(culqiConfig() && payments.culqiEnabled)) {
    return "El pago con tarjeta no está disponible ahora. Elige otra forma de pago.";
  }
  if (method === "yape_plin" && !payments.walletEnabled) {
    return "El pago con Yape o Plin por QR no está disponible ahora. Elige otra forma de pago.";
  }
  return null;
}

/**
 * Crea un pedido ya validado (checkout de la web y bot de WhatsApp): libera el stock de los pedidos vencidos, toma la
 * agencia oficial de Shalom u Olva, vende, refresca las fichas y manda los avisos después de responder.
 * La forma de pago y los límites por comprador se revisan antes, en quien llama.
 */
export async function submitOrder(
  db: Db,
  data: CheckoutInput,
  { agencies, source }: { agencies: (courier: Courier) => Promise<CourierAgency[]>; source?: string },
): Promise<SubmitOrderResult> {
  // Antes de vender, se libera el stock de los pedidos vencidos sin pagar (tarjeta a los 60 minutos, Yape/Plin a las
  // 2 horas): el cron corre cada 30 minutos; así, en el momento de comprar, el stock nunca queda retenido de más.
  const expired = await expireUnpaidOrders(db);
  for (const slug of expired.productSlugs) revalidateTag(cacheTags.product(slug), "max");
  if (expired.productSlugs.length) revalidateTag(cacheTags.catalog, "max");
  notifyAfterResponse(...expired.changes.map((change) => ({ type: "status" as const, change })));

  // Shalom u Olva: la agencia elegida de la lista manda (nombre y distrito oficiales). Otros envíos no llevan id de agencia.
  let input = { ...data, agencyId: undefined as string | undefined };
  const courier = methodCourier({ kind: "agency", slug: data.shippingMethod, name: "" });
  if (courier) {
    const resolved = resolveAgency(await agencies(courier), data.agencyId);
    if ("error" in resolved) return { ok: false, errors: { agencyName: resolved.error } };
    if (resolved.agency) input = { ...input, agencyId: resolved.agency.id, agencyName: agencyLabel(resolved.agency), ubigeo: resolved.agency.ubigeo };
  }

  const result = await placeOrder(db, input, source ? { source } : {});
  if (!result.ok) {
    switch (result.code) {
      case "out_of_stock":
      case "unavailable":
        return {
          ok: false,
          outOfStock: result.variantIds,
          errors: { form: "Alguna prenda se agotó mientras comprabas. Revisa tu carrito y vuelve a intentarlo." },
        };
      case "shipping":
        return { ok: false, errors: { shippingMethod: result.message } };
      case "address":
        return { ok: false, errors: { address: result.message } };
      case "agency":
        return { ok: false, errors: { agencyName: result.message } };
      case "coupon":
        return { ok: false, errors: { couponCode: result.message } };
    }
  }

  // El stock cambió: se refrescan las fichas vendidas (y el catálogo si alguna talla se agotó).
  for (const slug of result.productSlugs) revalidateTag(cacheTags.product(slug), "max");
  if (result.soldOut) revalidateTag(cacheTags.catalog, "max");
  notifyAfterResponse({ type: "placed", orderId: result.orderId, paymentMethod: data.paymentMethod });
  return { ok: true, orderId: result.orderId, number: result.number, totalCents: result.totalCents, shippingKind: result.shippingKind, input };
}
