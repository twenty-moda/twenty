"use client";

import { CircleAlert, FileText, Printer, Truck } from "lucide-react";
import Link from "next/link";
import { useCallback, useState, useTransition } from "react";
import { FieldError, FormAlert } from "@/components/admin/form-controls";
import { buttonClass } from "@/components/admin/ui";
import { AgencyPicker } from "@/components/checkout/agency-picker";
import { inputClass, Segmented, selectClass, SelectWrap } from "@/components/ui/form";
import { cn } from "@/lib/cn";
import { agencyLabel, COURIER_NAME, GUIDE_FIELDS, guideCodeText, type Courier } from "@/lib/couriers";
import { COURIER_PANEL_HINT, SHALOM_PACKAGE_LABEL, SHALOM_PACKAGES, type ShalomPackage, type ShipmentPayer } from "@/lib/courier-shipments";
import { formatPrice } from "@/lib/money";
import { idle, type ActionState } from "../../../_lib/action-state";
import { createCourierShipmentAction, discardCourierShipmentAction } from "../actions";

export type ShipmentView = {
  id: string;
  status: "creando" | "creada" | "sin_respuesta";
  courier: Courier;
  guideNumber: string | null;
  guideCode: string | null;
  registrationNumber: string | null;
  pickupKey: string | null;
  priceCents: number | null;
  payer: ShipmentPayer;
  paymentCode: string | null;
  paymentUrl: string | null;
  details: { origin?: string; destination?: string; package?: string };
  error: string | null;
};

export type ShipmentDefaults = {
  destination: { code: string; name: string } | null;
  recipient: { documentType: "dni" | "ce" | "ruc" | "passport"; document: string; names: string; paternal: string; maternal: string; phone: string; email: string };
  payer: ShipmentPayer;
  shalomPackage: ShalomPackage;
  weightKg: number;
  declaredValue: number;
  units: number;
};

type Props = {
  orderId: string;
  orderNumber: number;
  courier: Courier;
  shipment: ShipmentView | null;
  /** Se puede crear: pedido pagado sin entregar, sin guía anotada y con la API configurada. */
  canCreate: boolean;
  /** Falta algo en Envíos (agencia de origen, remitente o la cuenta de Shalom Pro). */
  missingSetup: string | null;
  defaults: ShipmentDefaults;
};

/** Crear la guía en Shalom u Olva desde el pedido, y ver la creada (rótulo, ticket, clave para recoger). */
export function CourierShipmentPanel({ orderId, orderNumber, courier, shipment, canCreate, missingSetup, defaults }: Props) {
  const name = COURIER_NAME[courier];
  const [state, setState] = useState<ActionState>(idle);
  const [pending, startTransition] = useTransition();

  if (shipment?.status === "creada") return <CreatedShipment orderNumber={orderNumber} shipment={shipment} />;

  if (shipment) {
    const discard = () => startTransition(async () => setState(await discardCourierShipmentAction(orderId, shipment.id)));
    return (
      <div className="space-y-3 rounded-xl border border-warning/50 p-4 text-sm">
        <p className="flex items-start gap-2 font-semibold text-warning">
          <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden /> {shipment.status === "creando" ? `Creando la guía en ${name}…` : `No sabemos si la guía se creó en ${name}`}
        </p>
        {shipment.status === "sin_respuesta" ? (
          <>
            {shipment.error ? <p className="text-muted">{shipment.error}</p> : null}
            <p className="text-muted">{COURIER_PANEL_HINT[courier]}</p>
            <button type="button" onClick={discard} disabled={pending} className={buttonClass("secondary", "sm")}>
              {pending ? "Un momento…" : "No se creó: volver a intentar"}
            </button>
          </>
        ) : (
          <p className="text-muted">Recarga la página en un minuto.</p>
        )}
        <FormAlert state={state} />
      </div>
    );
  }

  if (!canCreate) return null;
  if (missingSetup) {
    return (
      <p className="rounded-xl border border-line p-4 text-sm text-muted">
        Para crear la guía en {name} desde aquí, falta {missingSetup} en{" "}
        <Link href="/admin/envios" className="font-semibold text-white underline underline-offset-4">
          Envíos
        </Link>
        .
      </p>
    );
  }
  return <ShipmentForm orderId={orderId} courier={courier} defaults={defaults} />;
}

function CreatedShipment({ orderNumber, shipment }: { orderNumber: number; shipment: ShipmentView }) {
  const { courier } = shipment;
  const fields = GUIDE_FIELDS[courier];
  const rows: [string, string][] = [];
  if (shipment.guideNumber) rows.push([fields.number, shipment.guideNumber]);
  if (shipment.guideNumber && shipment.guideCode) rows.push([fields.code, guideCodeText(courier, shipment.guideCode)]);
  if (shipment.registrationNumber) rows.push(["N° de registro", shipment.registrationNumber]);
  if (shipment.pickupKey) rows.push([courier === "shalom" ? "Clave para recoger" : "PIN para recoger", shipment.pickupKey]);
  if (shipment.details.origin) rows.push(["Sale de", shipment.details.origin]);
  if (shipment.details.package) rows.push(["Paquete", shipment.details.package]);
  const price = shipment.priceCents !== null ? formatPrice(shipment.priceCents) : null;
  rows.push([
    "Flete",
    `${price ?? "—"} · ${shipment.payer === "cliente" ? "lo paga el cliente al recoger" : courier === "olva" ? "lo paga TWENTY con PagoEfectivo" : "lo paga TWENTY al dejarlo"}`,
  ]);
  return (
    <div className="space-y-3 rounded-xl border border-success/40 p-4 text-sm">
      <p className="flex items-center gap-2 font-semibold text-success">
        <Truck className="size-4" aria-hidden /> Guía creada en {COURIER_NAME[courier]}
      </p>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted">{label}</dt>
            <dd className="font-medium break-words">{value}</dd>
          </div>
        ))}
      </dl>
      {shipment.paymentCode ? (
        <p className="rounded-lg bg-raised p-3">
          Paga el código PagoEfectivo <strong className="tabular-nums">{shipment.paymentCode}</strong> antes de dejar el paquete en Olva.
          {shipment.paymentUrl ? (
            <>
              {" "}
              <a href={shipment.paymentUrl} target="_blank" rel="noopener noreferrer" className="font-semibold underline underline-offset-4">
                Pagar en línea
              </a>
            </>
          ) : null}
        </p>
      ) : null}
      {courier === "olva" && !shipment.guideNumber ? (
        <p className="text-xs text-muted">El N° de tracking sale en el rótulo («3123602-26»): anótalo abajo para que el cliente siga su envío.</p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <a href={`/admin/pedidos/${orderNumber}/guia/rotulo`} target="_blank" rel="noopener" className={buttonClass("primary", "sm")}>
          <Printer className="size-4" aria-hidden /> Rótulo (PDF)
        </a>
        {courier === "shalom" ? (
          <a href={`/admin/pedidos/${orderNumber}/guia/ticket`} target="_blank" rel="noopener" className={buttonClass("secondary", "sm")}>
            <FileText className="size-4" aria-hidden /> Ticket (PDF)
          </a>
        ) : null}
      </div>
    </div>
  );
}

const DOC_TYPES = [
  { value: "dni", label: "DNI" },
  { value: "ce", label: "CE" },
  { value: "ruc", label: "RUC" },
  { value: "passport", label: "Pasaporte" },
] as const;

function ShipmentForm({ orderId, courier, defaults }: { orderId: string; courier: Courier; defaults: ShipmentDefaults }) {
  const name = COURIER_NAME[courier];
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<ActionState>(idle);
  const [pending, startTransition] = useTransition();
  const [destination, setDestination] = useState(defaults.destination);
  const [agenciesDown, setAgenciesDown] = useState(false);
  const [r, setR] = useState(defaults.recipient);
  const [payer, setPayer] = useState<ShipmentPayer>(defaults.payer);
  const [pkg, setPkg] = useState<ShalomPackage>(defaults.shalomPackage);
  const [size, setSize] = useState({ weightKg: String(defaults.weightKg), lengthCm: courier === "olva" ? "30" : "", widthCm: courier === "olva" ? "20" : "", heightCm: courier === "olva" ? "10" : "" });
  const [declared, setDeclared] = useState(String(defaults.declaredValue));
  const onUnavailable = useCallback(() => setAgenciesDown(true), []);

  if (!open) {
    return (
      <div className="space-y-2">
        <button type="button" onClick={() => setOpen(true)} className={buttonClass("primary", "sm")}>
          <Truck className="size-4" aria-hidden /> Crear guía en {name}
        </button>
        <p className="text-xs text-muted">Se registra en {name} con los datos del pedido; luego imprimes el rótulo y dejas el paquete en la agencia.</p>
      </div>
    );
  }

  const num = (v: string) => (v.trim() === "" ? undefined : Number(v.replace(",", ".")));
  const submit = () =>
    startTransition(async () => {
      const recipientName = { names: r.names, phone: r.phone, document: r.document };
      const input =
        courier === "shalom"
          ? {
              courier,
              destination: destination ?? { code: "", name: "" },
              recipient: { ...recipientName, paternal: r.paternal, maternal: r.maternal },
              package: pkg,
              ...(pkg === "custom" ? { weightKg: num(size.weightKg), lengthCm: num(size.lengthCm), widthCm: num(size.widthCm), heightCm: num(size.heightCm) } : {}),
              payer,
            }
          : {
              courier,
              destination: destination ?? { code: "", name: "" },
              recipient: { ...recipientName, documentType: r.documentType, lastName: [r.paternal, r.maternal].filter(Boolean).join(" "), email: r.email },
              weightKg: num(size.weightKg),
              lengthCm: num(size.lengthCm),
              widthCm: num(size.widthCm),
              heightCm: num(size.heightCm),
              declaredValue: num(declared),
              payer,
            };
      setState(await createCourierShipmentAction(orderId, input));
    });

  const text = (key: keyof typeof r, label: string, opts: { inputMode?: "numeric" | "tel" | "email"; className?: string } = {}) => (
    <label className={cn("block", opts.className)}>
      <span className="mb-1.5 block text-sm font-medium">{label}</span>
      <input value={r[key]} onChange={(e) => setR({ ...r, [key]: e.target.value })} inputMode={opts.inputMode} className={inputClass} />
      <FieldError state={state} name={`recipient.${key === "paternal" || key === "maternal" ? (courier === "olva" ? "lastName" : key) : key}`} />
    </label>
  );
  const measure = (key: keyof typeof size, label: string) => (
    <label className="block">
      <span className="mb-1.5 block text-sm font-medium">{label}</span>
      <input value={size[key]} onChange={(e) => setSize({ ...size, [key]: e.target.value })} inputMode="decimal" className={inputClass} />
      <FieldError state={state} name={key} />
    </label>
  );

  return (
    <div className="space-y-4 rounded-xl border border-line p-4">
      <p className="font-semibold">Crear guía en {name}</p>

      <div>
        <span className="mb-1.5 block text-sm font-medium">{courier === "olva" ? "Tienda de Olva de destino" : "Agencia de destino"}</span>
        {agenciesDown ? (
          <p className="text-sm text-danger">No se pudo cargar la lista de agencias de {name}. Recarga la página en un rato.</p>
        ) : (
          <AgencyPicker
            courier={courier}
            id={`agencia-guia-${orderId}`}
            value={destination?.code ?? ""}
            onChange={(a) => setDestination({ code: a.id, name: agencyLabel(a) })}
            onUnavailable={onUnavailable}
            invalid={Boolean(state.fieldErrors?.["destination.code"])}
          />
        )}
        {!defaults.destination ? <p className="mt-1.5 text-xs text-warning">El cliente escribió la agencia a mano: búscala en la lista.</p> : null}
        <FieldError state={state} name="destination.code" />
      </div>

      <fieldset className="min-w-0 space-y-3">
        <legend className="mb-1.5 text-sm font-medium">Quién recoge</legend>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {courier === "olva" ? (
            <label className="block">
              <span className="mb-1.5 block text-sm font-medium">Documento</span>
              <SelectWrap>
                <select value={r.documentType} onChange={(e) => setR({ ...r, documentType: e.target.value as typeof r.documentType })} className={selectClass}>
                  {DOC_TYPES.map((d) => (
                    <option key={d.value} value={d.value}>
                      {d.label}
                    </option>
                  ))}
                </select>
              </SelectWrap>
            </label>
          ) : null}
          {text("document", courier === "olva" ? "Número" : "DNI, CE o RUC", { inputMode: "numeric" })}
          {text("phone", "Celular", { inputMode: "tel" })}
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {text("names", "Nombres")}
          {text("paternal", "Apellido paterno")}
          {text("maternal", "Apellido materno")}
        </div>
        {courier === "shalom" ? (
          <p className="text-xs text-muted">Si Shalom ya tiene registrado ese documento, usa los datos que tiene. Recoge con su documento y la clave de la guía.</p>
        ) : null}
      </fieldset>

      {courier === "shalom" ? (
        <div className="space-y-3">
          <label className="block">
            <span className="mb-1.5 block text-sm font-medium">Paquete</span>
            <SelectWrap>
              <select value={pkg} onChange={(e) => setPkg(e.target.value as ShalomPackage)} className={selectClass}>
                {SHALOM_PACKAGES.map((p) => (
                  <option key={p} value={p}>
                    {SHALOM_PACKAGE_LABEL[p]}
                  </option>
                ))}
              </select>
            </SelectWrap>
            <span className="mt-1.5 block text-xs text-muted">
              Propuesta para {defaults.units} {defaults.units === 1 ? "prenda" : "prendas"}. Algunas agencias solo reciben hasta cierto tamaño.
            </span>
          </label>
          {pkg === "custom" ? (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              {measure("weightKg", "Peso (kg)")}
              {measure("lengthCm", "Largo (cm)")}
              {measure("widthCm", "Ancho (cm)")}
              {measure("heightCm", "Alto (cm)")}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {measure("weightKg", "Peso (kg)")}
            {measure("lengthCm", "Largo (cm)")}
            {measure("widthCm", "Ancho (cm)")}
            {measure("heightCm", "Alto (cm)")}
          </div>
          <label className="block sm:max-w-48">
            <span className="mb-1.5 block text-sm font-medium">Valor declarado (S/)</span>
            <input value={declared} onChange={(e) => setDeclared(e.target.value)} inputMode="decimal" className={inputClass} />
            <FieldError state={state} name="declaredValue" />
          </label>
        </div>
      )}

      <div>
        <span className="mb-1.5 block text-sm font-medium">El flete lo paga</span>
        <Segmented
          label="Quién paga el flete"
          value={payer}
          onChange={setPayer}
          options={[
            { value: "cliente", label: "El cliente al recoger" },
            { value: "twenty", label: courier === "olva" ? "TWENTY (PagoEfectivo)" : "TWENTY al dejarlo" },
          ]}
        />
        {courier === "olva" ? (
          <p className="mt-1.5 text-xs text-muted">
            Desde Lima, «al recoger» solo vale en las tiendas propias de Olva. En los agentes, TWENTY paga un código de PagoEfectivo antes de dejar el paquete.
          </p>
        ) : null}
      </div>

      <FormAlert state={state} />
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={submit} disabled={pending} className={buttonClass("primary")}>
          {pending ? `Creando en ${name}… (hasta un minuto)` : `Crear guía en ${name}`}
        </button>
        <button type="button" onClick={() => setOpen(false)} disabled={pending} className={buttonClass("ghost")}>
          Cancelar
        </button>
      </div>
    </div>
  );
}
