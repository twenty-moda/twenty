"use server";

import { refresh, updateTag } from "next/cache";
import { redirect } from "next/navigation";
import { cacheTags } from "@/lib/cache-tags";
import { formatUnits } from "@/lib/inventory";
import { getDb } from "@/server/db/client";
import { holdActionSchema, holdInputSchema, resolveHold, separateGarments } from "@/server/services/stock-holds";
import { requireStaff } from "../../_lib/auth";
import { failure, success, type ActionState } from "../../_lib/action-state";

/** Si tocó el almacén de la web, la tienda muestra el stock nuevo. */
function refreshProducts(slugs: string[]) {
  for (const slug of slugs) updateTag(cacheTags.product(slug));
  if (slugs.length) updateTag(cacheTags.catalog);
}

/** Separar prendas: todo el equipo (pedido de TWENTY, 01/12/2026). */
export async function separateGarmentsAction(input: unknown): Promise<ActionState> {
  const staff = await requireStaff();
  const parsed = holdInputSchema.safeParse(input);
  if (!parsed.success) return failure(parsed.error.issues[0].message);
  const result = await separateGarments(getDb(), parsed.data, staff.id);
  if (!result.ok) return failure(result.message);
  refreshProducts(result.productSlugs);
  redirect("/admin/fallas");
}

/** «Vuelve a la venta» o «Dar de baja»: también todo el equipo; queda quién lo hizo. */
export async function resolveHoldAction(input: unknown): Promise<ActionState> {
  const staff = await requireStaff();
  const parsed = holdActionSchema.safeParse(input);
  if (!parsed.success) return failure(parsed.error.issues[0].message);
  const result = await resolveHold(getDb(), parsed.data, staff.id);
  if (!result.ok) return failure(result.message);
  refreshProducts(result.productSlugs);
  refresh();
  const units = formatUnits(parsed.data.quantity);
  return success(parsed.data.kind === "vuelve" ? `Listo: ${units} de vuelta a la venta.` : `Listo: ${units} de baja.`);
}
