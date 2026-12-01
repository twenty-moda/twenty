/**
 * Fotos chicas de producto. R2 sirve cada foto tal cual (unos 200 KB), así que una miniatura de 48 px bajaba la foto
 * entera. Cada foto de producto ("item/…") tiene además una copia de 256 px de ancho en "mini/item/…": la crea
 * `saveImage` al subirla y, para las de antes, `pnpm media:minis`. El loader la usa cuando el navegador pide 256 px o
 * menos (colores de la ficha, carrito, buscador, pedido).
 */
export const MINI_WIDTH = 256;

/** Solo las fotos de producto tienen copia chica. */
export const hasMini = (key: string) => key.startsWith("item/");

export const miniKey = (key: string) => `mini/${key}`;
