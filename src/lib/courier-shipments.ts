/**
 * Guías de Shalom y Olva creadas desde el panel: textos, propuestas y validaciones que usan el formulario del pedido y
 * el servidor (ver server/services/courier-shipments.ts).
 */
import type { Courier } from "./couriers";

/** Tamaños de Shalom Pro ("Envía ya"); `custom` = otra medida, por peso o por las tres medidas. */
export const SHALOM_PACKAGES = ["envelope", "xxs", "xs", "s", "m", "l", "custom"] as const;
export type ShalomPackage = (typeof SHALOM_PACKAGES)[number];
export const SHALOM_PACKAGE_LABEL: Record<ShalomPackage, string> = {
  envelope: "Sobre",
  xxs: "Caja paquete XXS",
  xs: "Caja paquete XS",
  s: "Caja paquete S",
  m: "Caja paquete M",
  l: "Caja paquete L",
  custom: "Otra medida (peso y medidas)",
};

/** Quién paga el flete: el cliente al recoger (como dice el checkout) o TWENTY. */
export const SHIPMENT_PAYERS = ["cliente", "twenty"] as const;
export type ShipmentPayer = (typeof SHIPMENT_PAYERS)[number];

/** Olva: categoría «Ropa y accesorios» y tope del valor declarado (desde S/ 500 pide declaración jurada). */
export const OLVA_CLOTHES_CATEGORY = 227;
export const OLVA_MAX_DECLARED_SOLES = 500;

/** Estados de un pedido en los que se puede crear la guía (ya pagado y todavía no entregado). */
export const SHIPMENT_ORDER_STATUSES = ["pagado", "en_preparacion", "enviado"] as const;

/** Una guía `creando` sin respuesta después de esto se trata como «sin respuesta» (la función se cortó). */
export const CREATING_STALE_MS = 3 * 60 * 1000;

/** Partículas de los apellidos compuestos ("De la Cruz", "Del Castillo", "San Martín"). */
const PARTICLES = new Set(["de", "del", "la", "las", "los", "y", "san", "da", "di", "van", "von", "mc"]);

/**
 * Nombre completo como lo escribió el cliente → nombres y apellidos paterno y materno (los dos últimos apellidos,
 * con sus partículas). Es una propuesta: el equipo la corrige en el formulario.
 */
export function splitFullName(fullName: string): { names: string; paternal: string; maternal: string } {
  const words = fullName.trim().split(/\s+/).filter(Boolean);
  const takeSurname = () => {
    const parts = [words.pop() ?? ""];
    while (words.length > 1 && PARTICLES.has(words.at(-1)!.toLowerCase())) parts.unshift(words.pop()!);
    return parts.join(" ");
  };
  if (words.length <= 1) return { names: words.join(" "), paternal: "", maternal: "" };
  if (words.length === 2) return { names: words[0], paternal: words[1], maternal: "" };
  const maternal = takeSurname();
  const paternal = words.length > 1 ? takeSurname() : "";
  return { names: words.join(" "), paternal, maternal };
}

/** Celular como lo piden Shalom y Olva: 9 dígitos que empiezan con 9 (sin +51, espacios ni guiones). `null` si no es. */
export function courierMobile(phone: string): string | null {
  let digits = phone.replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("51")) digits = digits.slice(2);
  return /^9\d{8}$/.test(digits) ? digits : null;
}

/** Peso propuesto: medio kilo por prenda (como la guía de remisión), mínimo medio kilo. */
export const suggestedWeightKg = (units: number) => Math.max(0.5, Math.round(units * 0.5 * 10) / 10);

/** Caja de Shalom propuesta por la cantidad de prendas. */
export function suggestedShalomPackage(units: number): ShalomPackage {
  if (units <= 1) return "xs";
  if (units <= 3) return "s";
  if (units <= 6) return "m";
  return "l";
}

/** Valor declarado propuesto para Olva: lo pagado por las prendas, hasta el tope sin declaración jurada. */
export const suggestedDeclaredSoles = (itemsCents: number) => Math.min(OLVA_MAX_DECLARED_SOLES, Math.max(0, Math.round(itemsCents / 100)));

/** Dónde se revisa una guía cuando la API no contestó. */
export const COURIER_PANEL_HINT: Record<Courier, string> = {
  shalom: "Revisa en pro.shalom.pe (Envíos) si la guía está: si está, anótala abajo a mano; si no, vuelve a intentar.",
  olva: "Si te llegó el correo de Olva o tienes el N° de registro, anota la guía abajo a mano; si no, vuelve a intentar.",
};
