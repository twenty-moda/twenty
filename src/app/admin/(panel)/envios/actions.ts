"use server";

import { refresh, updateTag } from "next/cache";
import { z } from "zod";
import { cacheTags } from "@/lib/cache-tags";
import { getDb } from "@/server/db/client";
import { setDistrictDeliveryPrice, updateShippingMethod } from "@/server/services/shipping";
import { courierShippingSettingsSchema, olvaSenderSchema, saveCourierShippingSettings, shipmentsApiFromEnv } from "@/server/services/courier-shipments";
import { requireAdmin } from "../../_lib/auth";
import { failure, form, formValues, success, zodFailure, type ActionState } from "../../_lib/action-state";

export async function saveShippingMethodAction(id: string, _: ActionState, fd: FormData): Promise<ActionState> {
  await requireAdmin();
  const name = form.text(fd, "name");
  if (name.length < 2) return failure("Escribe el nombre.");
  await updateShippingMethod(getDb(), id, {
    name,
    description: form.optional(fd, "description"),
    details: form
      .text(fd, "details")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
    isActive: form.bool(fd, "isActive"),
  });
  updateTag(cacheTags.shipping);
  refresh();
  return success("Guardado. El checkout ya muestra el cambio.");
}

const pricesSchema = z.array(z.object({ ubigeo: z.string().regex(/^\d{6}$/), priceCents: z.number().int().min(0).nullable() })).max(2000);

/** priceCents null = ese distrito deja de tener delivery Lima. */
export async function saveDeliveryPricesAction(updates: unknown): Promise<ActionState> {
  await requireAdmin();
  const parsed = pricesSchema.safeParse(updates);
  if (!parsed.success) return failure("Hay un precio que no es válido.");
  const db = getDb();
  for (const u of parsed.data) await setDistrictDeliveryPrice(db, u.ubigeo, u.priceCents);
  updateTag(cacheTags.shipping);
  refresh();
  return success(`${parsed.data.length} ${parsed.data.length === 1 ? "distrito actualizado" : "distritos actualizados"}.`);
}

// ─── Guías de Shalom y Olva ──────────────────────────────────────────────────

const settingsInput = courierShippingSettingsSchema.extend({
  // El remitente de Olva es opcional (si solo usan Shalom): todo vacío = sin remitente.
  olvaSender: z.unknown().transform((v, ctx) => {
    const sender = v as Record<string, string> | null;
    if (!sender || ["document", "firstNames", "lastName", "phone", "email"].every((k) => !String(sender[k] ?? "").trim())) return null;
    const parsed = olvaSenderSchema.safeParse(sender);
    if (parsed.success) return parsed.data;
    for (const issue of parsed.error.issues) ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
    return z.NEVER;
  }),
});

/** Agencia de Shalom donde dejan los paquetes, sede de Olva y remitente de Olva. */
export async function saveCourierShippingAction(input: unknown): Promise<ActionState> {
  await requireAdmin();
  const parsed = settingsInput.safeParse(input);
  if (!parsed.success) return { ...zodFailure(parsed.error), message: parsed.error.issues[0]?.message ?? "Revisa los campos marcados." };
  await saveCourierShippingSettings(getDb(), parsed.data);
  refresh();
  return success("Guardado. Ya se pueden crear guías desde los pedidos.");
}

/**
 * Conecta la cuenta de Shalom Pro de TWENTY en la API (la prueba en Shalom y la guarda cifrada allá). Aquí la
 * contraseña solo pasa: no se guarda ni se escribe en el log.
 */
export async function connectShalomProAction(_: ActionState, fd: FormData): Promise<ActionState> {
  await requireAdmin();
  const email = form.text(fd, "email").toLowerCase();
  const password = String(fd.get("password") ?? "");
  const values = { email: formValues(fd).email ?? "" };
  if (!z.email().safeParse(email).success) return failure("Escribe el correo con el que entran a pro.shalom.pe.", undefined, values);
  if (!password) return failure("Escribe la contraseña.", undefined, values);
  const api = shipmentsApiFromEnv();
  if (!api) return failure("La API de couriers no está configurada.", undefined, values);
  const result = await api.connectShalom(email, password);
  if (!result.ok) return failure(`Shalom no aceptó la cuenta: ${result.message}`, undefined, values);
  refresh();
  const sender = result.data.sender;
  return success(`Cuenta conectada${sender?.name ? `: las guías salen a nombre de ${[sender.name, sender.paternalSurname, sender.maternalSurname].filter(Boolean).join(" ")}` : ""}.`);
}
