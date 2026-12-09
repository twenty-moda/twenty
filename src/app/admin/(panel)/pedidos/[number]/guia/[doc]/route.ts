import { getDb } from "@/server/db/client";
import { getShipmentDocumentRef, shipmentsApiFromEnv } from "@/server/services/courier-shipments";
import { canAccess } from "@/lib/panel-access";
import { getStaff } from "../../../../../_lib/auth";

const DOCS = { rotulo: "label", ticket: "ticket" } as const;

/**
 * Rótulo (para pegar en el paquete) o ticket de Shalom de la guía creada desde el panel. Lo pide el servidor con la
 * llave de la API, que nunca llega al navegador.
 */
export async function GET(_: Request, { params }: RouteContext<"/admin/pedidos/[number]/guia/[doc]">) {
  const user = await getStaff();
  if (!user || !canAccess(user.role, "orders")) return new Response("No autorizado", { status: 401 });
  const { number, doc } = await params;
  const kind = DOCS[doc as keyof typeof DOCS];
  const n = Number(number);
  if (!kind || !Number.isInteger(n)) return new Response("No existe.", { status: 404 });
  const api = shipmentsApiFromEnv();
  const ref = await getShipmentDocumentRef(getDb(), n);
  if (!api || !ref) return new Response("Este pedido no tiene una guía creada desde el panel.", { status: 404 });
  if (kind === "ticket" && ref.courier !== "shalom") return new Response("Olva solo da el rótulo.", { status: 404 });

  let res: Response;
  try {
    res = await api.document(ref.courier, ref.externalId, kind);
  } catch {
    return new Response("La API no respondió. Inténtalo otra vez en un rato.", { status: 502 });
  }
  if (!res.ok || !res.body) {
    const body = (await res.json().catch(() => null)) as { message?: unknown } | null;
    const message = typeof body?.message === "string" ? body.message : `La API respondió ${res.status}.`;
    return new Response(`No se pudo traer el PDF: ${message}`, { status: 502, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  return new Response(res.body, {
    headers: {
      "content-type": res.headers.get("content-type") ?? "application/pdf",
      "content-disposition": `inline; filename="${doc}-pedido-${n}.pdf"`,
      "cache-control": "private, no-store",
    },
  });
}
