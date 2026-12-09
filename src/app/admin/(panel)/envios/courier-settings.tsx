"use client";

import { CheckCircle2, CircleAlert } from "lucide-react";
import { useActionState, useState, useTransition } from "react";
import { FieldError, FormAlert, SubmitButton } from "@/components/admin/form-controls";
import { buttonClass } from "@/components/admin/ui";
import { inputClass, Segmented, selectClass, SelectWrap } from "@/components/ui/form";
import { idle, type ActionState } from "../../_lib/action-state";
import { connectShalomProAction, saveCourierShippingAction } from "./actions";

type ShalomAccountView = { email: string; senderName: string | null; senderDocument: string | null } | null;
type Origin = { id: string; label: string; group: string };
type Sender = { documentType: "ruc" | "dni"; document: string; firstNames: string; lastName: string; phone: string; email: string };

type Props = {
  /** `undefined` = la API no respondió (no se sabe si está conectada). */
  shalomAccount: ShalomAccountView | undefined;
  shalomOrigins: Origin[] | null;
  olvaOrigins: Origin[] | null;
  shalomOrigin: { code: string; name: string } | null;
  olvaOrigin: { id: string; name: string } | null;
  sender: Sender;
};

/** Desde dónde salen las guías de Shalom y Olva que se crean en cada pedido, y quién las manda. */
export function CourierShippingSettingsForm({ shalomAccount, shalomOrigins, olvaOrigins, shalomOrigin, olvaOrigin, sender: initialSender }: Props) {
  const [shalom, setShalom] = useState(shalomOrigin?.code ?? "");
  const [olva, setOlva] = useState(olvaOrigin?.id ?? "");
  const [sender, setSender] = useState(initialSender);
  const [state, setState] = useState<ActionState>(idle);
  const [pending, startTransition] = useTransition();

  const save = () =>
    startTransition(async () => {
      const shalomPick = shalomOrigins?.find((o) => o.id === shalom);
      const olvaPick = olvaOrigins?.find((o) => o.id === olva);
      setState(
        await saveCourierShippingAction({
          shalomOrigin: shalomPick ? { code: shalomPick.id, name: shalomPick.label } : shalom && shalomOrigin?.code === shalom ? shalomOrigin : null,
          olvaOrigin: olvaPick ? { id: olvaPick.id, name: olvaPick.label } : olva && olvaOrigin?.id === olva ? olvaOrigin : null,
          olvaSender: sender,
        }),
      );
    });

  const senderField = (key: keyof Sender, label: string, inputMode?: "numeric" | "tel" | "email") => (
    <label className="block">
      <span className="mb-1.5 block text-sm font-medium">{label}</span>
      <input value={sender[key]} onChange={(e) => setSender({ ...sender, [key]: e.target.value })} inputMode={inputMode} className={inputClass} />
      <FieldError state={state} name={`olvaSender.${key}`} />
    </label>
  );

  return (
    <div className="space-y-6">
      <p className="text-sm text-muted">
        Con esto, en cada pedido por Shalom u Olva aparece «Crear guía»: se registra en el courier con los datos del cliente, sale el rótulo para pegar en el
        paquete y la guía queda en el pedido (el cliente la sigue y recibe su clave para recoger).
      </p>

      <section className="space-y-4">
        <h3 className="font-semibold">Shalom</h3>
        <ShalomAccount account={shalomAccount} />
        <label className="block">
          <span className="mb-1.5 block text-sm font-medium">Agencia donde dejas los paquetes</span>
          {shalomOrigins ? (
            <OriginSelect value={shalom} onChange={setShalom} origins={shalomOrigins} placeholder="Elige la agencia de Shalom" />
          ) : (
            <p className="text-sm text-danger">No se pudo traer la lista de agencias de Shalom. Recarga la página en un rato.</p>
          )}
          <span className="mt-1.5 block text-xs text-muted">Solo las agencias de Lima y Callao que despachan.</span>
        </label>
      </section>

      <section className="space-y-4 border-t border-line pt-6">
        <h3 className="font-semibold">Olva</h3>
        <label className="block">
          <span className="mb-1.5 block text-sm font-medium">Sede desde donde envías</span>
          {olvaOrigins ? (
            <OriginSelect value={olva} onChange={setOlva} origins={olvaOrigins} placeholder="Elige la sede de Olva" />
          ) : (
            <p className="text-sm text-danger">No se pudo traer la lista de sedes de Olva. Recarga la página en un rato.</p>
          )}
          <span className="mt-1.5 block text-xs text-muted">Olva no necesita cuenta: el remitente es TWENTY con estos datos.</span>
        </label>
        <div>
          <span className="mb-1.5 block text-sm font-medium">Remitente</span>
          <Segmented
            label="Documento del remitente"
            value={sender.documentType}
            onChange={(documentType) => setSender({ ...sender, documentType })}
            options={[
              { value: "ruc", label: "RUC" },
              { value: "dni", label: "DNI" },
            ]}
          />
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {senderField("document", sender.documentType === "ruc" ? "RUC" : "DNI", "numeric")}
          {senderField("firstNames", sender.documentType === "ruc" ? "Razón social" : "Nombres")}
          {sender.documentType === "dni" ? senderField("lastName", "Apellidos") : null}
          {senderField("phone", "Celular", "tel")}
          {senderField("email", "Correo (le llegan los avisos de Olva)", "email")}
        </div>
      </section>

      <FormAlert state={state} />
      <button type="button" onClick={save} disabled={pending} className={buttonClass("primary")}>
        {pending ? "Guardando…" : "Guardar"}
      </button>
    </div>
  );
}

function OriginSelect({ value, onChange, origins, placeholder }: { value: string; onChange: (v: string) => void; origins: Origin[]; placeholder: string }) {
  const groups = [...new Set(origins.map((o) => o.group))];
  return (
    <SelectWrap>
      <select value={value} onChange={(e) => onChange(e.target.value)} className={selectClass}>
        <option value="">{placeholder}</option>
        {groups.map((g) => (
          <optgroup key={g} label={g}>
            {origins
              .filter((o) => o.group === g)
              .map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
          </optgroup>
        ))}
      </select>
    </SelectWrap>
  );
}

function ShalomAccount({ account }: { account: ShalomAccountView | undefined }) {
  const [state, action] = useActionState(connectShalomProAction, idle);
  const [open, setOpen] = useState(account === null);
  return (
    <div className="space-y-3 rounded-xl border border-line p-4 text-sm">
      {account ? (
        <p className="flex items-start gap-2">
          <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />
          <span>
            Cuenta de Shalom Pro conectada: <strong>{account.email}</strong>.
            {account.senderName ? (
              <span className="block text-muted">
                Las guías salen a nombre de {account.senderName}
                {account.senderDocument ? ` (${account.senderDocument})` : ""}, el titular de la cuenta.
              </span>
            ) : null}
          </span>
        </p>
      ) : (
        <p className="flex items-start gap-2 text-warning">
          <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          {account === null ? "Falta conectar la cuenta de Shalom Pro de TWENTY: sin ella no se crean guías de Shalom." : "No se pudo consultar la cuenta de Shalom Pro."}
        </p>
      )}
      {open ? (
        <form action={action} className="space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1.5 block text-sm font-medium">Correo de pro.shalom.pe</span>
              <input name="email" type="email" autoComplete="off" defaultValue={state.values?.email ?? account?.email ?? ""} className={inputClass} />
            </label>
            <label className="block">
              <span className="mb-1.5 block text-sm font-medium">Contraseña</span>
              <input name="password" type="password" autoComplete="new-password" className={inputClass} />
            </label>
          </div>
          <p className="text-xs text-muted">
            Se prueba en Shalom y la guarda cifrada la API de couriers; la web de TWENTY no la guarda. Si cambian la contraseña en Shalom, pónganla aquí otra vez.
          </p>
          <FormAlert state={state} />
          <SubmitButton pendingLabel="Conectando… (hasta un minuto)">Conectar</SubmitButton>
        </form>
      ) : (
        <button type="button" onClick={() => setOpen(true)} className={buttonClass("secondary", "sm")}>
          Cambiar la cuenta o poner la contraseña nueva
        </button>
      )}
    </div>
  );
}
