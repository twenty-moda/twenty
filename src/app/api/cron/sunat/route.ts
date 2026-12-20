import { connection } from "next/server";
import { appUrl } from "@/lib/links";
import { getDb } from "@/server/db/client";
import { refreshPendingVoids, retryPendingSunat } from "@/server/services/pos";
import { retryPendingReturns } from "@/server/services/pos-returns";
import { retryPendingOrderReceipts } from "@/server/services/order-receipts";
import { emailPendingOrderReceipts, emailPendingSaleReceipts } from "@/server/services/receipt-emails";
import { sunatFromEnv } from "@/server/services/sunat";

/**
 * Vercel Cron (vercel.json, cada hora en el minuto 7, junto con el de pedidos vencidos: así despiertan la BD una sola
 * vez) con `Authorization: Bearer <CRON_SECRET>`: reenvía las
 * boletas, facturas y notas de crédito del punto de venta que quedaron pendientes, consulta las bajas pendientes o rechazadas y manda por correo los comprobantes
 * que ya se pueden mandar. El POS también lo hace después de cada venta.
 */
export async function GET(request: Request) {
  await connection();
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) return new Response("No autorizado", { status: 401 });
  const db = getDb();
  const client = sunatFromEnv();
  // Primero las ventas: una nota de crédito va contra un comprobante ya aceptado.
  const sales = await retryPendingSunat(db, client, { limit: 50 });
  const returns = await retryPendingReturns(db, client, { limit: 50 });
  // Bajas de ventas anuladas que no quedaron aceptadas: solo consulta el comprobante o el resumen, no pide bajas.
  const voids = await refreshPendingVoids(db, client, { limit: 50 });
  const web = await retryPendingOrderReceipts(db, client, { limit: 50 });
  const emails = await emailPendingSaleReceipts(db, appUrl(), { limit: 50 });
  const webEmails = await emailPendingOrderReceipts(db, appUrl(), { limit: 50 });
  return Response.json({ sales, returns, voids, web, emails, webEmails });
}
