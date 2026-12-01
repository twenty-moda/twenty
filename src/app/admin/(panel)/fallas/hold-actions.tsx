"use client";

import { Trash2, Undo2 } from "lucide-react";
import { useState, useTransition } from "react";
import { FormAlert } from "@/components/admin/form-controls";
import { buttonClass } from "@/components/admin/ui";
import { inputCompactClass } from "@/components/ui/form";
import { idle, type ActionState } from "@/lib/action-state";
import { cn } from "@/lib/cn";
import { formatUnits } from "@/lib/inventory";
import { resolveHoldAction } from "./actions";

/**
 * «Vuelve a la venta» (sube el stock) o «Dar de baja» (no tiene arreglo; pide confirmar). Con varias unidades se elige
 * cuántas. La lista la monta con `key` = id + unidades separadas: al cambiar, el formulario vuelve a empezar.
 */
export function HoldActions({ holdId, pending, sku }: { holdId: string; pending: number; sku: string }) {
  const [quantity, setQuantity] = useState(pending);
  const [confirming, setConfirming] = useState(false);
  const [state, setState] = useState<ActionState>(idle);
  const [busy, start] = useTransition();
  const run = (kind: "vuelve" | "baja") => start(async () => setState(await resolveHoldAction({ holdId, kind, quantity })));

  return (
    <div className="flex w-full flex-wrap items-center gap-2">
      {pending > 1 ? (
        <label className="flex items-center gap-2 text-sm">
          <span className="text-muted">Cant.</span>
          <input
            type="number"
            min={1}
            max={pending}
            inputMode="numeric"
            value={quantity}
            onChange={(e) => {
              setConfirming(false);
              setQuantity(Math.min(pending, Math.max(1, Math.floor(Number(e.target.value) || 1))));
            }}
            aria-label={`Cuántas de ${sku}`}
            className={cn(inputCompactClass, "w-20 text-center tabular-nums")}
          />
        </label>
      ) : null}
      <button type="button" disabled={busy} onClick={() => run("vuelve")} className={buttonClass("secondary")}>
        <Undo2 className="size-4" aria-hidden /> Vuelve a la venta
      </button>
      {confirming ? (
        <button key="confirm" type="button" disabled={busy} onClick={() => run("baja")} className={buttonClass("danger")}>
          {busy ? "Guardando…" : `Sí, dar de baja ${formatUnits(quantity)}`}
        </button>
      ) : (
        <button key="ask" type="button" disabled={busy} onClick={() => setConfirming(true)} className={cn(buttonClass("ghost"), "hover:text-danger")}>
          <Trash2 className="size-4" aria-hidden /> Dar de baja
        </button>
      )}
      {state.status === "error" ? <FormAlert state={state} /> : null}
    </div>
  );
}
