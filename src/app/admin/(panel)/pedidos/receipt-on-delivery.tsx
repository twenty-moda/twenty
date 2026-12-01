"use client";

import { useState, useTransition } from "react";
import { FormAlert } from "@/components/admin/form-controls";
import { idle, type ActionState } from "@/lib/action-state";
import { cn } from "@/lib/cn";
import { setReceiptOnDeliveryAction } from "./actions";

/**
 * Ajuste «Comprobante al entregar» (pedido de TWENTY, 01/12/2026): apagado, al pasar a Entregado no sale ningún
 * comprobante solo, porque el equipo registra el pedido en la caja al verificar el pago. Solo el admin lo cambia.
 */
export function ReceiptOnDeliverySwitch({ on, canChange }: { on: boolean; canChange: boolean }) {
  const [state, setState] = useState<ActionState>(idle);
  const [pending, startTransition] = useTransition();
  const toggle = () => startTransition(async () => setState(await setReceiptOnDeliveryAction(!on)));

  return (
    <div className="max-w-sm space-y-1">
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-describedby="comprobante-al-entregar"
        disabled={!canChange || pending}
        onClick={toggle}
        className="-ml-1 flex min-h-10 items-center gap-2.5 rounded-lg px-1 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-70"
      >
        <span aria-hidden className={cn("relative h-5 w-9 shrink-0 rounded-full border transition", on ? "border-success bg-success" : "border-line bg-raised")}>
          <span className={cn("absolute top-0.5 left-0.5 size-3.5 rounded-full transition", on ? "translate-x-4 bg-black" : "bg-muted")} />
        </span>
        {pending ? "Guardando…" : "Comprobante al entregar"}
      </button>
      <p id="comprobante-al-entregar" className="text-xs text-subtle">
        {on
          ? "Al pasar un pedido a Entregado sale solo su boleta (o nota de venta) y le llega al cliente."
          : "Apagado: al entregar no sale ningún comprobante. Si un pedido no se registró en caja, se emite desde el pedido."}
        {canChange ? "" : " Solo el administrador lo cambia."}
      </p>
      {state.status === "error" ? <FormAlert state={state} /> : null}
    </div>
  );
}
