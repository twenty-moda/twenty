"use client";

import { Check, Copy, Ellipsis } from "lucide-react";
import { useEffect, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent } from "react";
import { Sheet } from "@/components/ui/sheet";

/** Navegador interno de TikTok: «musical_ly» y «BytedanceWebview» en iPhone y Android; «AppName/trill» en algunas regiones. */
const TIKTOK = /TikTok|musical_ly|Bytedance|AppName\/trill/i;
const noop = () => () => {};

type Chat = { phone: string; text: string; href: string };

/**
 * TikTok no deja que su navegador abra otras apps de mensajería: el enlace wa.me se queda dentro de TikTok y
 * WhatsApp no se abre. Ahí, al tocar cualquier enlace de WhatsApp de la tienda (ficha, botón flotante, menú,
 * footer, contacto, pedido…) se abre este panel con las dos salidas que sí funcionan: abrir la página en el
 * navegador del teléfono, donde el botón sí abre WhatsApp, o copiar el número y el mensaje.
 * Fuera de TikTok no hace nada: Instagram, Facebook, Safari y Chrome abren WhatsApp bien.
 */
export function WhatsAppInApp() {
  const inTikTok = useSyncExternalStore(noop, () => TIKTOK.test(navigator.userAgent), () => false);
  const [open, setOpen] = useState(false);
  const [chat, setChat] = useState<Chat>({ phone: "", text: "", href: "" });
  const [copied, setCopied] = useState<"phone" | "text" | "failed" | null>(null);
  const [blocked, setBlocked] = useState(false);

  useEffect(() => {
    if (!inTikTok) return;
    // En window y en burbuja: corre después del onClick de React, donde el botón flotante arma el mensaje con la prenda.
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
      // El «Intentar abrir WhatsApp igual» del panel sí tiene que salir: si se atrapa, solo vuelve a abrir el panel.
      if (!(link instanceof HTMLAnchorElement) || link.hasAttribute("data-whatsapp-direct")) return;
      let url: URL;
      try {
        url = new URL(link.href);
      } catch {
        return;
      }
      if (url.hostname !== "wa.me" && url.hostname !== "api.whatsapp.com") return;
      event.preventDefault();
      setChat({
        phone: url.pathname.replace(/\D/g, "") || (url.searchParams.get("phone") ?? "").replace(/\D/g, ""),
        text: url.searchParams.get("text") ?? "",
        href: link.href,
      });
      setCopied(null);
      setBlocked(false);
      setOpen(true);
    };
    window.addEventListener("click", onClick);
    return () => window.removeEventListener("click", onClick);
  }, [inTikTok]);

  if (!inTikTok) return null;

  const copy = async (what: "phone" | "text", event: ReactMouseEvent<HTMLButtonElement>) => {
    const value = what === "phone" ? `+${chat.phone}` : chat.text;
    setCopied((await copyText(value, event.currentTarget)) ? what : "failed");
  };

  // Si WhatsApp se abre, la página pierde el foco o se oculta. Si a los 2 s sigue aquí, TikTok lo bloqueó: se dice.
  const tryApp = () => {
    setBlocked(false);
    let left = false;
    const leave = () => {
      left = true;
    };
    window.addEventListener("blur", leave, { once: true });
    document.addEventListener("visibilitychange", leave, { once: true });
    window.setTimeout(() => {
      window.removeEventListener("blur", leave);
      document.removeEventListener("visibilitychange", leave);
      if (!left && document.visibilityState === "visible") setBlocked(true);
    }, 2000);
  };

  return (
    <Sheet open={open} onClose={() => setOpen(false)} side="bottom" title="WhatsApp desde TikTok">
      {/* El navegador de TikTok dibuja hasta el borde de abajo del iPhone pero da safe-area 0: con pb-safe el último
          enlace quedaba sobre la barra de deslizar y el toque no entraba. Mínimo 2,5rem pase lo que pase. */}
      <div className="space-y-6 px-4 pt-4 pb-[max(env(safe-area-inset-bottom),2.5rem)]">
        <p className="text-sm text-muted">TikTok no deja abrir WhatsApp desde su navegador. Tienes dos formas de escribirnos:</p>

        <section>
          <h3 className="font-semibold">1. Abre la tienda en tu navegador</h3>
          <p className="mt-1 text-sm text-muted">
            Toca{" "}
            <span className="inline-flex translate-y-0.5 items-center rounded-md bg-raised px-1.5 py-0.5 text-white" aria-label="los tres puntos">
              <Ellipsis className="size-4" aria-hidden />
            </span>{" "}
            arriba a la derecha y elige <strong className="font-semibold text-white">«Abrir en el navegador»</strong>. Ahí el botón de WhatsApp sí abre
            la app, y sigues en la misma prenda.
          </p>
        </section>

        <section>
          <h3 className="font-semibold">{chat.phone ? "2. O escríbenos tú" : "2. O copia el mensaje"}</h3>
          {chat.phone ? (
            <p className="mt-2 text-2xl font-semibold tracking-wide select-all">{formatPhone(chat.phone)}</p>
          ) : null}
          <div className="mt-3 flex flex-wrap gap-2">
            {chat.phone ? (
              <button type="button" onClick={(e) => copy("phone", e)} className={buttonClass(true)}>
                {copied === "phone" ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}
                {copied === "phone" ? "¡Número copiado!" : "Copiar número"}
              </button>
            ) : null}
            {chat.text ? (
              <button type="button" onClick={(e) => copy("text", e)} className={buttonClass(!chat.phone)}>
                {copied === "text" ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}
                {copied === "text" ? "¡Mensaje copiado!" : "Copiar mensaje"}
              </button>
            ) : null}
          </div>
          <p role="status" className="mt-2 text-sm text-muted">
            {copied === "failed"
              ? "No se pudo copiar. Mantén presionado el número para copiarlo."
              : chat.phone && chat.text
                ? "Escríbenos a este número por WhatsApp. El mensaje lleva el enlace de la prenda, así sabemos de cuál nos hablas."
                : null}
          </p>
        </section>

        {/* Por si alguna versión de TikTok sí lo deja pasar. Sin target: muchos navegadores de apps ignoran _blank. */}
        <div className="pb-2 text-center">
          <a href={appHref(chat)} data-whatsapp-direct onClick={tryApp} className="inline-flex min-h-11 items-center text-sm text-subtle underline underline-offset-4">
            Intentar abrir WhatsApp igual
          </a>
          {blocked ? (
            <p role="status" className="text-sm text-warning">
              TikTok no dejó abrir WhatsApp. Usa una de las dos formas de arriba.
            </p>
          ) : null}
        </div>
      </div>
    </Sheet>
  );
}

/**
 * En iPhone, el esquema de la app (`whatsapp://`) va directo a WhatsApp si TikTok lo deja; si no, no pasa nada y la
 * página sigue igual. `wa.me` solo cargaría la web de WhatsApp dentro de TikTok. En Android se deja `wa.me`: un
 * esquema que el WebView no maneja deja una página de error en lugar de la prenda.
 */
function appHref(chat: Chat) {
  if (!/iPhone|iPad|iPod/i.test(navigator.userAgent)) return chat.href;
  const query = new URLSearchParams();
  if (chat.phone) query.set("phone", chat.phone);
  if (chat.text) query.set("text", chat.text);
  return `whatsapp://send?${query.toString().replace(/\+/g, "%20")}`;
}

function buttonClass(primary: boolean) {
  return primary
    ? "inline-flex h-11 items-center gap-2 rounded-full bg-white px-5 text-sm font-semibold text-black"
    : "inline-flex h-11 items-center gap-2 rounded-full border border-line px-5 text-sm font-semibold";
}

/** 51987654321 → +51 987 654 321. Otros países, tal cual con el +. */
function formatPhone(digits: string) {
  const peru = /^51(9\d{2})(\d{3})(\d{3})$/.exec(digits);
  return peru ? `+51 ${peru[1]} ${peru[2]} ${peru[3]}` : `+${digits}`;
}

/**
 * Copia al portapapeles. El navegador de TikTok en Android suele negar `navigator.clipboard`; el método antiguo
 * (seleccionar un textarea y `execCommand("copy")`) sí funciona. El textarea va dentro del <dialog>: con el panel
 * abierto el resto de la página está inerte y ahí no se puede seleccionar nada.
 */
async function copyText(value: string, from: HTMLElement): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = value;
    area.style.cssText = "position:fixed;top:0;left:0;opacity:0;font-size:16px";
    (from.closest("dialog") ?? document.body).append(area);
    area.select();
    area.setSelectionRange(0, value.length);
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {}
    area.remove();
    return ok;
  }
}
