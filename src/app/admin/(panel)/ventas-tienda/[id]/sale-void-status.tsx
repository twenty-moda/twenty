"use client";

import { RotateCw } from "lucide-react";
import { useState, useTransition } from "react";
import { buttonClass } from "@/components/admin/ui";
import { retrySaleVoidAction } from "../actions";
import { VoidBadge } from "../sunat-status";

type Props = {
  saleId: string;
  status: string;
  code: string | null;
  message: string | null;
  /** El resumen diario o la comunicación de baja ("RC-20261219-1"). */
  voidRef: string | null;
  /** La venta ya está anulada en TWENTY (si no, la baja rechazada se vuelve a pedir con «Anular venta»). */
  voided: boolean;
  canRetry: boolean;
};

/**
 * La baja de la boleta o factura en SUNAT: en qué quedó, el motivo de SUNAT si la rechazó y, en una venta anulada
 * cuya baja no se aceptó, el botón para consultarla (pendiente) o volver a pedirla (rechazada).
 */
export function SaleVoidStatus({ saleId, status, code, message, voidRef, voided, canRetry }: Props) {
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [pending, startTransition] = useTransition();
  const upper = status.toUpperCase();
  const retryable = voided && canRetry && upper !== "ACEPTADO";

  return (
    <section aria-label="Baja en SUNAT" className="space-y-2 rounded-2xl border border-line p-4">
      <div className="flex flex-wrap items-center gap-2">
        <VoidBadge status={status} />
        {voidRef ? <span className="font-mono text-xs text-subtle">{voidRef}</span> : null}
      </div>
      {upper === "RECHAZADO" ? (
        <p className="text-sm">
          {voided
            ? "La venta está anulada aquí, pero en SUNAT el comprobante sigue vigente. Se vuelve a consultar sola cada hora; si sigue vigente, hay que volver a pedir la baja."
            : "La venta no se anuló: en SUNAT el comprobante sigue vigente."}
        </p>
      ) : upper === "PENDIENTE" ? (
        <p className="text-sm text-muted">SUNAT recibió la baja y la está procesando. Se vuelve a consultar sola cada hora.</p>
      ) : null}
      {message && upper !== "ACEPTADO" ? (
        <p className="text-sm text-muted">
          Motivo de SUNAT{code ? ` (código ${code})` : ""}: {message}
        </p>
      ) : upper === "RECHAZADO" ? (
        <p className="text-sm text-muted">Esta baja se pidió antes de que el sistema guardara el motivo de SUNAT: al volver a pedirla, el motivo queda aquí.</p>
      ) : null}
      {result ? <p className={result.ok ? "text-sm text-success" : "text-sm text-danger"}>{result.message}</p> : null}
      {retryable ? (
        <button
          type="button"
          disabled={pending}
          onClick={() => startTransition(async () => setResult(await retrySaleVoidAction(saleId)))}
          className={buttonClass("secondary")}
        >
          <RotateCw className="size-4" aria-hidden /> {pending ? "Consultando a SUNAT…" : upper === "PENDIENTE" && voidRef ? "Consultar la baja" : "Volver a pedir la baja"}
        </button>
      ) : null}
    </section>
  );
}
