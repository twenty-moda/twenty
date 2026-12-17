/** Anchos de las fotos de los emails (el doble de lo que se ve, para pantallas nítidas). */
export const EMAIL_IMAGE_WIDTHS = [160, 400, 600] as const;
/** Fotos que manda el bot de WhatsApp: se ven a pantalla completa en el celular. */
export const WHATSAPP_IMAGE_WIDTH = 1080;
/** Los que acepta /api/email-image (se redondea hacia arriba al siguiente). */
export const JPEG_IMAGE_WIDTHS = [...EMAIL_IMAGE_WIDTHS, WHATSAPP_IMAGE_WIDTH] as const;

/**
 * URL de una imagen para un email (o para WhatsApp, que tampoco acepta WebP). Las del bucket pasan por
 * /api/email-image (JPEG); las de /public que ya son JPEG o PNG van directo.
 */
export function emailImageSrc(path: string, baseUrl: string, width: number): string {
  // Absolutas y cid: (imagen adjunta en el mismo email, p. ej. la captura del pago) van tal cual.
  if (/^(https?:\/\/|cid:)/.test(path)) return path;
  if (path.startsWith("/")) return `${baseUrl}${path}`;
  return `${baseUrl}/api/email-image/${path.split("/").map(encodeURIComponent).join("/")}?w=${width}`;
}
