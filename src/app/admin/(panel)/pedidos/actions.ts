"use server";

import { refresh, revalidateTag } from "next/cache";
import { z } from "zod";
import { cacheTags } from "@/lib/cache-tags";
import { appUrl } from "@/lib/links";
import { formatPrice } from "@/lib/money";
import { SALE_DOCUMENT_TYPES } from "@/lib/pos";
import { canTransition, ORDER_STATUSES, STATUS_INFO } from "@/lib/order-status";
import { parseSoles, REFUND_REASONS } from "@/lib/refunds";
import { getDb } from "@/server/db/client";
import { notifyAfterResponse } from "@/server/order-events";
import { watchGuideAfterResponse } from "@/server/courier-events";
import { emailConfigured } from "@/server/services/email";
import { planOrderEmails } from "@/server/services/order-notifications";
import { parseTrackingInput } from "@/lib/couriers";
import { changeOrderStatus, getOrderById, getOrderCourier, setOrderTracking, updateInternalNote } from "@/server/services/orders";
import { culqiFromEnv } from "@/server/services/payments";
import { getReceiptOnDelivery, issueOrderReceipt, sendOrderReceiptToSunat, setOrderReceiptType, setReceiptOnDelivery } from "@/server/services/order-receipts";
import { emailOrderReceipt, type ReceiptEmailResult } from "@/server/services/receipt-emails";
import { refundOrder, resolvePendingRefund, type RefundResult } from "@/server/services/refunds";
import { sunatFromEnv } from "@/server/services/sunat";
import { createCourierShipment, discardCourierShipment, shipmentInputSchema, shipmentsApiFromEnv } from "@/server/services/courier-shipments";
import { requireAdmin, requireOrders } from "../../_lib/auth";
import { failure, success, zodFailure, type ActionState } from "../../_lib/action-state";

const statusSchema = z.enum(ORDER_STATUSES);
const refundReasonSchema = z.enum(REFUND_REASONS);

/** Prendas agotadas del formulario: campos "agotada:<id de order_items>" con las unidades. */
function soldOutFromForm(formData: FormData) {
  return [...formData.entries()].flatMap(([key, value]) =>
    key.startsWith("agotada:") && Number(value) > 0 ? [{ orderItemId: key.slice("agotada:".length), quantity: Number(value) }] : [],
  );
}

/** Fichas y catálogo a refrescar cuando cambió el stock en la tienda. */
function revalidateStock(productSlugs: string[]) {
  if (!productSlugs.length) return;
  for (const slug of productSlugs) revalidateTag(cacheTags.product(slug), "max");
  revalidateTag(cacheTags.catalog, "max");
}

export async function changeStatusAction(orderId: string, _: ActionState, formData: FormData): Promise<ActionState> {
  const admin = await requireOrders();
  const to = statusSchema.safeParse(formData.get("to"));
  if (!to.success) return failure("Estado no válido.");
  if (admin.role !== "admin" && formData.get("refund") === "on") return failure("Devolver el dinero lo hace el admin.");
  const note = String(formData.get("note") ?? "").slice(0, 500);
  const customerMessage = String(formData.get("customerMessage") ?? "").slice(0, 1000);
  const notifyCustomer = formData.get("notifyCustomer") === "on";
  // Shalom u Olva: la guía se guarda antes del cambio de estado, así el email de "enviado" ya la lleva.
  const courier = formData.has("trackingNumber") ? await getOrderCourier(getDb(), orderId) : null;
  if (courier) {
    const tracking = parseTrackingInput(courier, formData.get("trackingNumber"), formData.get("trackingCode"));
    if (!tracking.ok) return failure(tracking.message);
    if (tracking.tracking) {
      const previous = await setOrderTracking(getDb(), orderId, tracking.tracking);
      // Olva muestra la guía recién al recibir el paquete: al marcarlo como enviado se vuelve a vigilar.
      watchGuideAfterResponse(courier, previous, tracking.tracking, { again: courier === "olva" && to.data === "enviado" });
    }
  }

  // Anular devolviendo el dinero: primero la devolución. Si no se hace, el pedido no se anula.
  let refund: Extract<RefundResult, { ok: true }> | null = null;
  if (to.data === "anulado" && formData.get("refund") === "on") {
    const reason = refundReasonSchema.safeParse(formData.get("refundReason"));
    if (!reason.success) return failure("Elige el motivo de la devolución.");
    const order = await getOrderById(getDb(), orderId);
    if (!order || !canTransition(order.status, "anulado")) return failure("Ese cambio de estado no está permitido.");
    const method = formData.get("refundMethod") === "culqi" ? "culqi" : "manual";
    const result = await refundOrder(getDb(), method === "culqi" ? culqiFromEnv() : null, {
      orderId,
      amount: "all",
      method,
      reason: reason.data,
      note,
      soldOut: soldOutFromForm(formData),
      clearStock: formData.get("clearStock") === "on",
      userId: admin.id,
    });
    if (!result.ok) {
      if (result.pending) refresh();
      return failure(`${result.message} El pedido no se anuló.`);
    }
    refund = result;
    revalidateStock(result.productSlugs);
  }

  const result = await changeOrderStatus(getDb(), { orderId, to: to.data, note, customerMessage, userId: admin.id });
  if (!result.ok) {
    if (!refund) return failure(result.message);
    notifyAfterResponse({ type: "refund", orderId, refundId: refund.refundId, userId: admin.id, notifyCustomer });
    refresh();
    return failure(`Devolviste ${formatPrice(refund.amountCents)}, pero el pedido no se pudo anular: ${result.message}`);
  }
  // Con devolución, el email de "anulado" ya dice cuánto se devolvió.
  const event = { type: "status" as const, change: result.change, notifyCustomer };
  notifyAfterResponse(event);
  const emailed = emailConfigured() && planOrderEmails(event).customer ? " Le avisamos al cliente por email." : "";
  // Volvió stock a la tienda: se refrescan esas fichas y el catálogo (una talla agotada puede volver).
  if (result.restocked) revalidateStock(result.productSlugs);
  refresh();
  const refunded = refund ? ` ${refund.method === "culqi" ? "Devolviste" : "Registraste la devolución de"} ${formatPrice(refund.amountCents)}.` : "";
  return success(
    (result.restocked ? `Pedido ${STATUS_INFO[to.data].label.toLowerCase()}. Las prendas volvieron al stock.` : `Estado cambiado a “${STATUS_INFO[to.data].label}”.`) +
      refunded +
      emailed,
  );
}

export async function refundAction(orderId: string, _: ActionState, formData: FormData): Promise<ActionState> {
  const admin = await requireAdmin();
  const reason = refundReasonSchema.safeParse(formData.get("refundReason"));
  if (!reason.success) return failure("Elige el motivo de la devolución.");
  const all = formData.get("amountMode") === "todo";
  const amount = all ? "all" : parseSoles(String(formData.get("amount") ?? ""));
  if (amount !== "all" && !Number.isFinite(amount)) return failure("Escribe el monto en soles, por ejemplo 49.90.");
  const method = formData.get("method") === "culqi" ? "culqi" : "manual";
  const notifyCustomer = formData.get("notifyCustomer") === "on";

  const result = await refundOrder(getDb(), method === "culqi" ? culqiFromEnv() : null, {
    orderId,
    amount,
    method,
    reason: reason.data,
    note: String(formData.get("note") ?? "").slice(0, 500),
    customerMessage: String(formData.get("customerMessage") ?? "").slice(0, 1000),
    soldOut: soldOutFromForm(formData),
    clearStock: formData.get("clearStock") === "on",
    userId: admin.id,
  });
  if (!result.ok) {
    // Pendiente: la devolución quedó guardada y se muestra en el pedido para confirmarla.
    if (result.pending) refresh();
    return failure(result.message);
  }
  notifyAfterResponse({ type: "refund", orderId, refundId: result.refundId, userId: admin.id, notifyCustomer });
  revalidateStock(result.productSlugs);
  refresh();
  const emailed = emailConfigured() && notifyCustomer ? " Le avisamos al cliente por email." : "";
  const stock = result.productSlugs.length ? " Las prendas agotadas quedaron sin stock en la tienda." : "";
  return success(
    `${result.method === "culqi" ? "Devolviste" : "Registraste la devolución de"} ${formatPrice(result.amountCents)}${result.method === "culqi" ? " por Culqi" : ""}.${stock}${emailed}`,
  );
}

/** Devolución que Culqi no confirmó: el admin revisó CulqiPanel y dice si se hizo. */
export async function resolveRefundAction(orderId: string, refundId: string, done: boolean): Promise<ActionState> {
  const admin = await requireAdmin();
  const ok = await resolvePendingRefund(getDb(), { orderId, refundId, done });
  if (!ok) return failure("Esa devolución ya no está pendiente.");
  if (done) notifyAfterResponse({ type: "refund", orderId, refundId, userId: admin.id });
  refresh();
  return success(done ? "Devolución confirmada." : "Devolución descartada: ese monto se puede volver a devolver.");
}

export async function saveTrackingAction(orderId: string, _: ActionState, formData: FormData): Promise<ActionState> {
  await requireOrders();
  const courier = await getOrderCourier(getDb(), orderId);
  if (!courier) return failure("Este pedido no va por Shalom ni por Olva.");
  const tracking = parseTrackingInput(courier, formData.get("trackingNumber"), formData.get("trackingCode"));
  if (!tracking.ok) return failure(tracking.message);
  const previous = await setOrderTracking(getDb(), orderId, tracking.tracking);
  watchGuideAfterResponse(courier, previous, tracking.tracking);
  refresh();
  return success(tracking.tracking ? "Guía guardada. El cliente ve el seguimiento en la página de su pedido." : "Guía borrada.");
}

// ─── Guía en Shalom u Olva ───────────────────────────────────────────────────

/** Crea la guía en el courier con lo que el equipo revisó en el formulario (el origen y el remitente salen de Envíos). */
export async function createCourierShipmentAction(orderId: string, input: unknown): Promise<ActionState> {
  const user = await requireOrders();
  const api = shipmentsApiFromEnv();
  if (!api) return failure("La API de couriers no está configurada.");
  const parsed = shipmentInputSchema.safeParse(input);
  if (!parsed.success) return { ...zodFailure(parsed.error), message: parsed.error.issues[0]?.message ?? "Revisa los campos marcados." };
  const result = await createCourierShipment(getDb(), api, { orderId, input: parsed.data, userId: user.id });
  if (!result.ok) {
    if (result.uncertain) refresh();
    return failure(result.message);
  }
  if (result.guide) watchGuideAfterResponse(result.courier, result.previous, result.guide);
  refresh();
  const { shipment } = result;
  const number = shipment.guideNumber ?? shipment.registrationNumber;
  return success(
    `Guía creada${number ? `: ${number}` : ""}.${shipment.pickupKey ? ` Clave para recoger: ${shipment.pickupKey}.` : ""} Imprime el rótulo y pégalo en el paquete.`,
  );
}

/** La API no contestó y en el courier no está la guía (o ya se anotó a mano): se puede volver a intentar. */
export async function discardCourierShipmentAction(orderId: string, shipmentId: string): Promise<ActionState> {
  await requireOrders();
  const ok = await discardCourierShipment(getDb(), orderId, shipmentId);
  refresh();
  return ok ? success("Listo: ya puedes volver a crear la guía.") : failure("Esa guía ya no está pendiente.");
}

export async function saveInternalNoteAction(orderId: string, _: ActionState, formData: FormData): Promise<ActionState> {
  await requireOrders();
  await updateInternalNote(getDb(), orderId, String(formData.get("note") ?? "").slice(0, 2000));
  refresh();
  return success("Nota guardada.");
}

// ─── Comprobante del pedido ──────────────────────────────────────────────────

const receiptTypeSchema = z.enum(SALE_DOCUMENT_TYPES);

/**
 * «Comprobante al entregar» (solo admin): prendido, sale solo al pasar a Entregado; apagado, se emite a mano desde el
 * pedido (TWENTY registra los pedidos en la caja al verificar el pago).
 */
export async function setReceiptOnDeliveryAction(on: boolean): Promise<ActionState> {
  await requireAdmin();
  await setReceiptOnDelivery(getDb(), on === true);
  refresh();
  return success(on ? "Listo: el comprobante sale solo al pasar a Entregado." : "Listo: al entregar ya no sale ningún comprobante solo.");
}

/** Qué comprobante sale (nota de venta, boleta o factura), mientras no se haya emitido. */
export async function setOrderReceiptTypeAction(orderId: string, type: string): Promise<ActionState> {
  await requireOrders();
  const parsed = receiptTypeSchema.safeParse(type);
  if (!parsed.success) return failure("Elige nota de venta, boleta o factura.");
  const db = getDb();
  const result = await setOrderReceiptType(db, orderId, parsed.data);
  if (!result.ok) return failure(result.message);
  refresh();
  return success((await getReceiptOnDelivery(db)) ? "Listo: ese comprobante sale cuando el pedido pase a Entregado." : "Listo: ese es el que sale con «Emitir y enviar».");
}

/** Mensaje para el panel según cómo quedó el comprobante y su correo. */
function receiptOutcome(sunat: { status: string | null; message: string | null }, email: ReceiptEmailResult): ActionState {
  if (sunat.status === "rechazado") return failure(`SUNAT lo rechazó: ${sunat.message ?? "revisa los datos del cliente"}.`);
  if (sunat.status === "pendiente") return failure(`Quedó pendiente en SUNAT${sunat.message ? ` (${sunat.message})` : ""}. Se reintenta solo; le llega al cliente cuando SUNAT lo acepte.`);
  return email === "sent" ? success("Comprobante emitido y enviado al correo del cliente.") : success("Comprobante emitido.");
}

/** Emite y manda el comprobante de un pedido ya entregado (con el ajuste apagado, o de los entregados antes del 26/11). */
export async function issueOrderReceiptAction(orderId: string): Promise<ActionState> {
  await requireOrders();
  const db = getDb();
  const result = await issueOrderReceipt(db, orderId, sunatFromEnv());
  if (!result.ok) return failure(result.message);
  const email = await emailOrderReceipt(db, orderId, appUrl()).catch(() => "skipped" as const);
  refresh();
  return receiptOutcome(result, email);
}

/** Vuelve a mandar a SUNAT una boleta o factura pendiente (misma Idempotency-Key: nunca sale otra). */
export async function retryOrderReceiptAction(orderId: string, receiptId: string): Promise<ActionState> {
  await requireOrders();
  const db = getDb();
  const sunat = await sendOrderReceiptToSunat(db, receiptId, sunatFromEnv());
  const email = sunat.status === "aceptado" ? await emailOrderReceipt(db, orderId, appUrl()).catch(() => "skipped" as const) : "waiting";
  refresh();
  return receiptOutcome(sunat, email);
}

/** Vuelve a mandar el comprobante al correo del pedido. */
export async function emailOrderReceiptAction(orderId: string): Promise<ActionState> {
  await requireOrders();
  let result: ReceiptEmailResult;
  try {
    result = await emailOrderReceipt(getDb(), orderId, appUrl(), { force: true });
  } catch (error) {
    console.error("[email] comprobante:", error instanceof Error ? error.message : error);
    return failure("No se pudo mandar el correo. Inténtalo otra vez en un rato.");
  }
  refresh();
  if (result === "waiting") return failure("Todavía no: le llega cuando SUNAT acepte el comprobante.");
  if (result === "skipped") return failure("No se mandó: el pedido no está entregado, el comprobante se dio de baja o los correos no están configurados.");
  return success("Comprobante enviado al correo del cliente.");
}
