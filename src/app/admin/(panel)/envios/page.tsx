import type { Metadata } from "next";
import { Suspense } from "react";
import { AdminPage, Card } from "@/components/admin/ui";
import { getDb } from "@/server/db/client";
import { listDeliveryDistricts, listShippingMethods } from "@/server/services/shipping";
import { requireAdmin } from "../../_lib/auth";
import { DeliveryPricesEditor, ShippingMethodForm } from "./shipping-forms";
import { CourierShippingSettingsForm } from "./courier-settings";
import { courierMobile } from "@/lib/courier-shipments";
import { getSiteSettings } from "@/server/services/content";
import { getCourierShippingSettings, shipmentsApiFromEnv } from "@/server/services/courier-shipments";

// El admin se arma en el servidor en cada visita (lee la sesión): no se exige navegación instantánea.
export const instant = false;
export const metadata: Metadata = { title: "Envíos" };

export default async function ShippingPage() {
  await requireAdmin();
  const db = getDb();
  const [methods, districts] = await Promise.all([listShippingMethods(db, { includeInactive: true }), listDeliveryDistricts(db)]);
  return (
    <AdminPage title="Envíos" description="Cómo se entregan los pedidos. El cliente elige primero la forma de entrega y luego solo llena lo que esa opción necesita.">
      <div className="space-y-4">
        {shipmentsApiFromEnv() ? (
          <Card title="Guías de Shalom y Olva">
            <Suspense fallback={<div className="h-64 animate-pulse rounded-xl bg-raised" aria-busy="true" />}>
              <CourierShippingSettings />
            </Suspense>
          </Card>
        ) : null}
        <Card title={`Delivery Lima: precio por distrito (${districts.length} distritos)`}>
          <p className="mb-4 text-sm text-muted">Solo los distritos de esta lista ven “Delivery Lima” en el checkout. Los demás eligen agencia o recojo.</p>
          <DeliveryPricesEditor districts={districts} />
        </Card>
        {methods.map((m) => (
          <Card key={m.id} title={m.name}>
            <ShippingMethodForm method={m} />
          </Card>
        ))}
      </div>
    </AdminPage>
  );
}

/** Lee de la API la cuenta de Shalom Pro y las listas de origen; si algo no responde, el formulario lo dice. */
async function CourierShippingSettings() {
  const api = shipmentsApiFromEnv()!;
  const db = getDb();
  const [cfg, site, account, shalomOrigins, olvaOrigins] = await Promise.all([
    getCourierShippingSettings(db),
    getSiteSettings(db),
    process.env.MATHYU_SHALOM_API_KEY ? api.shalomAccount().catch(() => undefined) : Promise.resolve(undefined),
    process.env.MATHYU_SHALOM_API_KEY ? api.shalomOrigins().catch(() => null) : Promise.resolve(null),
    process.env.MATHYU_OLVA_API_KEY ? api.olvaOrigins().catch(() => null) : Promise.resolve(null),
  ]);
  const sender = cfg.olvaSender ?? {
    documentType: "ruc" as const,
    document: site.company.ruc,
    firstNames: site.company.legalName,
    lastName: "",
    phone: courierMobile(site.contact.whatsapp) ?? courierMobile(site.contact.phone) ?? "",
    email: site.company.notificationEmail || site.contact.email,
  };
  return (
    <CourierShippingSettingsForm
      shalomAccount={
        account === undefined
          ? undefined
          : account && {
              email: account.email,
              senderName: account.sender ? [account.sender.name, account.sender.paternalSurname, account.sender.maternalSurname].filter(Boolean).join(" ") : null,
              senderDocument: account.sender?.document ? `${account.sender.documentType ?? "Doc."} ${account.sender.document}` : null,
            }
      }
      shalomOrigins={shalomOrigins?.map((o) => ({ id: o.code, label: `${o.name} — ${o.address}`.slice(0, 160), group: o.district || o.province })) ?? null}
      olvaOrigins={olvaOrigins?.map((o) => ({ id: o.id, label: `${o.name} — ${o.address}`, group: o.department })) ?? null}
      shalomOrigin={cfg.shalomOrigin}
      olvaOrigin={cfg.olvaOrigin}
      sender={sender}
    />
  );
}
