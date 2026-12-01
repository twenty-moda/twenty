import { PackageX } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { AdminPage, Badge, buttonClass, EmptyState, FilterTabs, formatDateTime, Pagination, SearchBox } from "@/components/admin/ui";
import { formatUnits, HOLD_REASON_LABEL } from "@/lib/inventory";
import { getDb } from "@/server/db/client";
import { listWarehouses } from "@/server/services/inventory";
import { listHolds, type HoldRow } from "@/server/services/stock-holds";
import { requireStaff } from "../../_lib/auth";
import { HoldActions } from "./hold-actions";

// Lista filtrada por la URL (vista, búsqueda, página): se arma en el servidor en cada visita.
export const instant = false;
export const metadata: Metadata = { title: "Prendas falladas" };

export default async function HoldsPage({ searchParams }: PageProps<"/admin/fallas">) {
  await requireStaff();
  const params = await searchParams;
  const history = params.vista === "historial";
  const q = typeof params.q === "string" ? params.q : undefined;
  const page = Number(params.pagina) || 1;
  const href = (patch: Record<string, string | undefined>) => {
    const next = new URLSearchParams();
    for (const [k, v] of Object.entries({ vista: history ? "historial" : undefined, q, ...patch })) if (v) next.set(k, v);
    const s = next.toString();
    return `/admin/fallas${s ? `?${s}` : ""}`;
  };

  const db = getDb();
  const [result, warehouses] = await Promise.all([listHolds(db, { pendingOnly: !history, q, page }), listWarehouses(db)]);
  const showWarehouse = warehouses.length > 1;

  return (
    <AdminPage
      title="Prendas falladas"
      description="Prendas apartadas de la venta por una falla u otro motivo. Al separarlas baja el stock; cuando se arreglan vuelven a la venta, y si no tienen arreglo se dan de baja. Cada paso queda con el nombre de quien lo hizo."
      actions={
        <Link href="/admin/fallas/separar" className={buttonClass("primary")}>
          <PackageX className="size-4" aria-hidden /> Separar prendas
        </Link>
      }
    >
      <div className="mb-5 space-y-4">
        <FilterTabs
          items={[
            { href: "/admin/fallas", label: "Separadas ahora", count: result.pendingUnits, active: !history },
            { href: "/admin/fallas?vista=historial", label: "Historial", active: history },
          ]}
        />
        <SearchBox placeholder="Buscar SKU o producto" defaultValue={q} hidden={{ vista: history ? "historial" : undefined }} />
      </div>
      {result.rows.length === 0 ? (
        <EmptyState title={q ? `Nada separado con “${q}”` : history ? "Todavía no se separó ninguna prenda" : "No hay prendas separadas"}>
          {q ? null : "Cuando una prenda tenga una falla, sepárala aquí: baja el stock y queda en esta lista."}
        </EmptyState>
      ) : (
        <>
          <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line">
            {result.rows.map((h) => (
              <HoldItem key={h.id} hold={h} showWarehouse={showWarehouse} />
            ))}
          </ul>
          <Pagination page={result.page} pageCount={result.pageCount} href={(p) => href({ pagina: String(p) })} />
        </>
      )}
    </AdminPage>
  );
}

function HoldItem({ hold: h, showWarehouse }: { hold: HoldRow; showWarehouse: boolean }) {
  return (
    <li className="flex flex-wrap items-start gap-x-4 gap-y-3 px-4 py-3 text-sm">
      <span className="min-w-[12rem] flex-1">
        <span className="font-medium">{h.productName}</span> · {h.colorName} · Talla {h.sizeLabel}
        <span className="block font-mono text-xs text-subtle">{h.sku}</span>
        {h.note ? <span className="mt-1 block whitespace-pre-line">{h.note}</span> : null}
      </span>
      <span className="flex min-w-[9rem] flex-col items-start gap-1">
        <Badge tone={h.pending === 0 ? "neutral" : h.reason === "falla" ? "warning" : "info"}>{HOLD_REASON_LABEL[h.reason]}</Badge>
        <span className="tabular-nums">
          {h.pending === 0 ? "Ya no está separada" : h.pending === h.quantity ? `${formatUnits(h.quantity)} separada${h.quantity === 1 ? "" : "s"}` : `Quedan ${h.pending} de ${h.quantity}`}
        </span>
      </span>
      <span className="w-full space-y-0.5 text-xs text-subtle sm:w-80 sm:text-right">
        <span className="block">
          Separó {h.userName ?? "alguien que ya no está en el equipo"} <span className="whitespace-nowrap">· {formatDateTime(h.createdAt)}</span>
          {showWarehouse ? ` · ${h.warehouseName}` : ""}
        </span>
        {h.actions.map((a, i) => (
          <span key={i} className="block text-muted">
            {a.kind === "vuelve" ? "Volvió a la venta" : "Dada de baja"}: {formatUnits(a.quantity)} · {a.userName ?? "—"}{" "}
            <span className="whitespace-nowrap">· {formatDateTime(a.createdAt)}</span>
          </span>
        ))}
      </span>
      {h.pending > 0 ? <HoldActions key={`${h.id}-${h.pending}`} holdId={h.id} pending={h.pending} sku={h.sku} /> : null}
    </li>
  );
}
