"use client";

import { ScanBarcode, Trash2 } from "lucide-react";
import { useMemo, useState, useTransition } from "react";
import { CameraScan } from "@/components/admin/camera-scanner";
import { Combobox } from "@/components/admin/combobox";
import { FormAlert } from "@/components/admin/form-controls";
import { buttonClass } from "@/components/admin/ui";
import { Field, inputCompactClass, Segmented, selectClass, SelectWrap } from "@/components/ui/form";
import { failure, idle, type ActionState } from "@/lib/action-state";
import { cn } from "@/lib/cn";
import { formatUnits, HOLD_REASON_LABEL, HOLD_REASONS, type HoldReason } from "@/lib/inventory";
import type { PickerVariant } from "@/server/services/inventory";
import { separateGarmentsAction } from "../actions";

type Warehouse = { id: string; name: string; sellsOnline: boolean };
type Variant = Omit<PickerVariant, "costCents">;
type Line = { variantId: string; quantity: number };

const variantLabel = (v: Variant) => `${v.productName} · ${v.colorName} · ${v.sizeLabel} · ${v.sku}`;

export function SeparateForm({ warehouses, variants }: { warehouses: Warehouse[]; variants: Variant[] }) {
  const [warehouseId, setWarehouseId] = useState((warehouses.find((w) => w.sellsOnline) ?? warehouses[0]).id);
  const [reason, setReason] = useState<HoldReason>("falla");
  const [note, setNote] = useState("");
  const [lines, setLines] = useState<Line[]>([]);
  const [query, setQuery] = useState("");
  const [state, setState] = useState<ActionState>(idle);
  const [pending, startTransition] = useTransition();

  // Se arman una vez: con el lector cada lectura es una ráfaga de teclas.
  const { byId, byLabel, bySku, options } = useMemo(
    () => ({
      byId: new Map(variants.map((v) => [v.variantId, v])),
      byLabel: new Map(variants.map((v) => [variantLabel(v), v])),
      bySku: new Map(variants.map((v) => [v.sku.toUpperCase(), v])),
      options: variants.map((v) => ({ value: variantLabel(v) })),
    }),
    [variants],
  );
  const units = lines.reduce((s, l) => s + l.quantity, 0);

  // Lector de código de barras: escribe el SKU y manda Enter. Si la prenda ya está, suma una.
  const pick = (value: string) => {
    const v = byLabel.get(value) ?? bySku.get(value.trim().toUpperCase());
    setQuery("");
    if (!v) {
      setState(failure(`No hay una prenda con el código “${value.trim()}”.`));
      return;
    }
    setState(idle);
    setLines((ls) => (ls.some((l) => l.variantId === v.variantId) ? ls.map((l) => (l.variantId === v.variantId ? { ...l, quantity: l.quantity + 1 } : l)) : [...ls, { variantId: v.variantId, quantity: 1 }]));
  };

  const submit = () =>
    startTransition(async () => {
      const result = await separateGarmentsAction({ warehouseId, reason, note: note.trim() || null, lines });
      // Si salió bien, la acción ya llevó a la lista.
      if (result) setState(result);
    });

  return (
    <div className="space-y-5 pb-28">
      <div className="flex flex-wrap gap-4">
        <div className="min-w-56 flex-1 space-y-1.5">
          <p className="text-sm font-medium">Motivo</p>
          <Segmented label="Motivo" value={reason} onChange={setReason} options={HOLD_REASONS.map((r) => ({ value: r, label: HOLD_REASON_LABEL[r] }))} />
        </div>
        {/* Con un solo almacén (hoy, Tienda Gamarra) no hay nada que elegir. */}
        {warehouses.length > 1 ? (
          <Field label="Almacén" className="min-w-48 flex-1">
            {(a11y) => (
              <SelectWrap>
                <select {...a11y} value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)} className={selectClass}>
                  {warehouses.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
                </select>
              </SelectWrap>
            )}
          </Field>
        ) : null}
      </div>

      <Field label={reason === "falla" ? "Qué falla tiene" : "Por qué se separa"} optional={reason === "falla"}>
        {(a11y) => (
          <textarea
            {...a11y}
            rows={2}
            maxLength={300}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={reason === "falla" ? "Ej. Costura abierta en la pierna" : "Ej. Se prestó para una sesión de fotos"}
            className={cn(inputCompactClass, "h-auto py-2")}
          />
        )}
      </Field>

      <div>
        <p className="mb-1.5 flex items-center gap-2 text-sm font-medium">
          <ScanBarcode className="size-4" aria-hidden /> Prendas
        </p>
        <CameraScan onScan={pick}>
          <Combobox
            options={options}
            value={query}
            onChange={setQuery}
            onPick={pick}
            maxResults={40}
            label="Buscar prenda o escanear el código"
            placeholder="Escanea el código o busca por nombre, color o SKU"
          />
        </CameraScan>
        <p className="mt-1.5 text-xs text-muted">Con la pistola o la cámara: cada lectura suma una unidad.</p>
      </div>

      {lines.length ? (
        <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line">
          {lines.map((l) => {
            const v = byId.get(l.variantId)!;
            const available = v.levels[warehouseId] ?? 0;
            const short = l.quantity > available;
            return (
              <li key={l.variantId} className={cn("flex flex-wrap items-center gap-3 px-4 py-3", short && "bg-danger/5")}>
                <span className="min-w-[10rem] flex-1 text-sm">
                  <span className="font-semibold">{v.productName}</span> · {v.colorName} · Talla {v.sizeLabel}
                  <span className="block font-mono text-xs text-subtle">
                    {v.sku}
                    <span className={cn("ml-2 font-sans", short ? "text-danger" : "text-muted")}>Hay {available}</span>
                  </span>
                </span>
                <label className="flex items-center gap-2 text-sm">
                  <span className="text-muted">Cant.</span>
                  <input
                    type="number"
                    min={1}
                    inputMode="numeric"
                    value={l.quantity}
                    onChange={(e) => setLines((ls) => ls.map((x) => (x.variantId === l.variantId ? { ...x, quantity: Math.max(1, Math.floor(Number(e.target.value) || 1)) } : x)))}
                    aria-label={`Cantidad ${v.sku}`}
                    className={cn(inputCompactClass, "w-20 text-center tabular-nums")}
                  />
                </label>
                <button type="button" aria-label={`Quitar ${v.sku}`} onClick={() => setLines((ls) => ls.filter((x) => x.variantId !== l.variantId))} className={cn(buttonClass("ghost"), "px-3 hover:text-danger")}>
                  <Trash2 className="size-4" aria-hidden />
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}

      <div className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-ink/95 px-4 pt-3 backdrop-blur-md pb-safe lg:left-64">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-3">
          <button type="button" onClick={submit} disabled={pending || lines.length === 0} className={buttonClass("primary")}>
            {pending ? "Separando…" : lines.length ? `Separar ${formatUnits(units)}` : "Agrega prendas"}
          </button>
          <FormAlert state={state} />
        </div>
      </div>
    </div>
  );
}
