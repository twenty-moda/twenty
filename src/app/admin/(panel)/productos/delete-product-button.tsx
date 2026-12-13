"use client";

import { Trash2 } from "lucide-react";
import { useState, useTransition } from "react";
import { FormAlert } from "@/components/admin/form-controls";
import { buttonClass } from "@/components/admin/ui";
import { idle, type ActionState } from "../../_lib/action-state";
import { deleteProductAction } from "./actions";

/** Borra el producto para siempre: pide confirmar en un segundo botón (no se puede deshacer). */
export function DeleteProductButton({ productId, disabled }: { productId: string; disabled?: boolean }) {
  const [pending, startTransition] = useTransition();
  const [confirming, setConfirming] = useState(false);
  const [state, setState] = useState<ActionState>(idle);
  return (
    <div className="space-y-3">
      {confirming ? (
        <div className="space-y-3 rounded-xl border border-danger/40 bg-danger/5 p-4">
          <p className="text-sm font-semibold">¿Eliminar este producto para siempre? No se puede deshacer.</p>
          <div className="flex flex-wrap gap-2">
            <button
              key="yes"
              type="button"
              disabled={pending}
              onClick={() => startTransition(async () => setState(await deleteProductAction(productId)))}
              className={buttonClass("danger")}
            >
              <Trash2 className="size-4" aria-hidden /> {pending ? "Eliminando…" : "Sí, eliminar para siempre"}
            </button>
            <button key="no" type="button" disabled={pending} onClick={() => setConfirming(false)} className={buttonClass("secondary")}>
              Cancelar
            </button>
          </div>
        </div>
      ) : (
        <button key="ask" type="button" disabled={disabled} onClick={() => setConfirming(true)} className={buttonClass("danger")}>
          <Trash2 className="size-4" aria-hidden /> Eliminar para siempre
        </button>
      )}
      <FormAlert state={state} />
    </div>
  );
}
