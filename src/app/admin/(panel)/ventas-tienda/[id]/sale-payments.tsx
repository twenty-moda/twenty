"use client";

import { Plus, X } from "lucide-react";
import { useActionState, useEffect, useState } from "react";
import { FormAlert, SubmitButton } from "@/components/admin/form-controls";
import { buttonClass, formatDateTime } from "@/components/admin/ui";
import { Field, inputCompactClass, selectClass, SelectWrap } from "@/components/ui/form";
import { cn } from "@/lib/cn";
import { formatPrice } from "@/lib/money";
import { PAYMENT_LABEL, PAYMENT_METHODS, type PaymentMethod } from "@/lib/pos";
import { parseSoles } from "@/lib/refunds";
import type { PaymentChange } from "@/server/services/pos";
import { idle } from "../../../_lib/action-state";
import { changeSalePaymentsAction } from "../actions";

type Payment = { method: PaymentMethod; amountCents: number; receivedCents: number | null; reference: string | null };
/** `cash`: el pago en efectivo como estaba (lo recibido da el vuelto del ticket; se conserva si ese pago sigue igual). */
type Row = { key: number; method: PaymentMethod; amount: string; reference: string; cash: { amountCents: number; receivedCents: number } | null };

type Props = {
  saleId: string;
  totalCents: number;
  payments: Payment[];
  changes: PaymentChange[];
  /** Solo el admin cambia el medio de pago, y solo de una venta pagada. */
  canChange: boolean;
  /** Número de la caja si ya se cerró: entonces no se mueve efectivo. */
  closedSessionNumber: number | null;
};

const soles = (cents: number) => (cents / 100).toFixed(2);
const describe = (rows: Payment[]) => rows.map((p) => `${PAYMENT_LABEL[p.method]} ${formatPrice(p.amountCents)}`).join(" + ");

/** El pago de la venta, cómo cambiarlo (admin) y los cambios anteriores. */
export function SalePayments({ saleId, totalCents, payments, changes, canChange, closedSessionNumber }: Props) {
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  return (
    <section aria-label="Pago" className="space-y-3 rounded-2xl border border-line p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-semibold">Pago</p>
        {canChange && !open ? (
          <button
            type="button"
            onClick={() => {
              setNotice(null);
              setOpen(true);
            }}
            className={buttonClass("secondary", "sm")}
          >
            Cambiar medio de pago
          </button>
        ) : null}
      </div>
      <ul className="space-y-1 text-sm">
        {payments.map((p, i) => (
          <li key={i} className="flex flex-wrap justify-between gap-2">
            <span>
              {PAYMENT_LABEL[p.method]}
              {p.reference ? <span className="ml-2 font-mono text-xs text-subtle">Op. {p.reference}</span> : null}
            </span>
            <span className="tabular-nums">{formatPrice(p.amountCents)}</span>
          </li>
        ))}
      </ul>
      {notice ? (
        <p role="status" className="text-sm text-success">
          {notice}
        </p>
      ) : null}
      {open ? (
        <ChangeForm
          saleId={saleId}
          totalCents={totalCents}
          payments={payments}
          closedSessionNumber={closedSessionNumber}
          onClose={() => setOpen(false)}
          onSaved={(message) => {
            setNotice(message);
            setOpen(false);
          }}
        />
      ) : null}
      {changes.length ? (
        <div className="space-y-1 border-t border-line pt-3">
          <p className="text-xs font-semibold text-muted">Cambios del medio de pago</p>
          <ul className="space-y-2 text-xs text-muted">
            {changes.map((c) => (
              <li key={c.id}>
                {describe(c.before)} → {describe(c.after)}
                {c.reason ? <span className="block">{c.reason}</span> : null}
                <span className="block text-subtle">
                  {formatDateTime(c.createdAt)}
                  {c.userName ? ` · ${c.userName}` : ""}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

type ChangeFormProps = {
  saleId: string;
  totalCents: number;
  payments: Payment[];
  closedSessionNumber: number | null;
  onClose: () => void;
  onSaved: (message: string) => void;
};

function ChangeForm({ saleId, totalCents, payments, closedSessionNumber, onClose, onSaved }: ChangeFormProps) {
  const [state, action] = useActionState(changeSalePaymentsAction.bind(null, saleId), idle);
  const [rows, setRows] = useState<Row[]>(() =>
    payments.map((p, i) => ({
      key: i,
      method: p.method,
      amount: soles(p.amountCents),
      reference: p.reference ?? "",
      cash: p.method === "efectivo" && p.receivedCents !== null ? { amountCents: p.amountCents, receivedCents: p.receivedCents } : null,
    })),
  );
  // Guardado: se cierra el formulario y la página ya trae los pagos nuevos.
  useEffect(() => {
    if (state.status === "success" && state.message) onSaved(state.message);
  }, [state, onSaved]);
  const update = (key: number, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const cents = rows.map((r) => parseSoles(r.amount));
  const valid = cents.every((c) => Number.isInteger(c) && c > 0);
  const paid = valid ? cents.reduce((s, c) => s + c, 0) : Number.NaN;
  const diff = valid ? totalCents - paid : 0;
  const next = rows.map((r, i) => ({
    method: r.method,
    amountCents: cents[i],
    // Lo recibido en efectivo (para el vuelto) solo se conserva si ese pago sigue igual.
    receivedCents: r.method === "efectivo" && r.cash?.amountCents === cents[i] ? r.cash.receivedCents : null,
    reference: r.method === "efectivo" ? null : r.reference.trim() || null,
  }));

  return (
    <form action={action} className="space-y-3 rounded-xl border border-line p-3">
      <ul className="space-y-2">
        {rows.map((r) => (
          <li key={r.key} className="flex flex-wrap items-end gap-2">
            <Field label="Medio" className="w-36">
              {(a11y) => (
                <SelectWrap>
                  <select {...a11y} value={r.method} onChange={(e) => update(r.key, { method: e.target.value as PaymentMethod })} className={cn(selectClass, "h-10 text-sm")}>
                    {PAYMENT_METHODS.map((m) => (
                      <option key={m} value={m}>
                        {PAYMENT_LABEL[m]}
                      </option>
                    ))}
                  </select>
                </SelectWrap>
              )}
            </Field>
            <Field label="Monto (S/)" className="w-28">
              {(a11y) => <input {...a11y} inputMode="decimal" value={r.amount} onChange={(e) => update(r.key, { amount: e.target.value })} className={inputCompactClass} />}
            </Field>
            {r.method !== "efectivo" ? (
              <Field label="N° de operación" className="w-40">
                {(a11y) => <input {...a11y} value={r.reference} maxLength={60} onChange={(e) => update(r.key, { reference: e.target.value })} placeholder="Opcional" className={inputCompactClass} />}
              </Field>
            ) : null}
            {rows.length > 1 ? (
              <button type="button" aria-label="Quitar este pago" onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))} className={buttonClass("ghost", "sm")}>
                <X className="size-4" aria-hidden />
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {rows.length < 5 ? (
        <button
          type="button"
          onClick={() => setRows((rs) => [...rs, { key: Math.max(...rs.map((x) => x.key)) + 1, method: "yape", amount: diff > 0 ? soles(diff) : "", reference: "", cash: null }])}
          className={buttonClass("ghost", "sm")}
        >
          <Plus className="size-4" aria-hidden /> Otro medio
        </button>
      ) : null}
      <p className={cn("text-sm tabular-nums", valid && diff === 0 ? "text-muted" : "text-danger")}>
        Total de la venta {formatPrice(totalCents)}
        {!valid ? " · revisa los montos" : diff > 0 ? ` · faltan ${formatPrice(diff)}` : diff < 0 ? ` · sobran ${formatPrice(-diff)}` : ""}
      </p>
      <Field label="¿Por qué se cambia? (opcional)">
        {(a11y) => <input {...a11y} name="reason" maxLength={200} placeholder="Ej. Pagó con Yape, se marcó efectivo" className={inputCompactClass} />}
      </Field>
      <input type="hidden" name="payments" value={JSON.stringify(next)} />
      <p className="text-xs text-subtle">
        La boleta o factura no cambia (SUNAT no recibe el medio de pago). Cambian la caja, su reporte y Reportes.
        {closedSessionNumber !== null ? ` La caja #${closedSessionNumber} ya se cerró: el efectivo ya se contó, así que solo se cambia entre Yape, Plin, tarjeta y transferencia.` : ""}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <SubmitButton pendingLabel="Guardando…" disabled={!valid || diff !== 0}>
          Guardar el pago
        </SubmitButton>
        <button type="button" onClick={onClose} className={buttonClass("ghost")}>
          Cancelar
        </button>
      </div>
      <FormAlert state={state} />
    </form>
  );
}
