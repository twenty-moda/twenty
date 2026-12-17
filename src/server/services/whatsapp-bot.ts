/**
 * Herramientas del bot de WhatsApp (el bot vive en la API de Mathyu's Solutions y llama a /api/bot/tools). Aquí está
 * lo que cada herramienta responde; las lecturas del catálogo, envíos y ajustes llegan ya cacheadas (`BotData`), así
 * una conversación no despierta la base salvo para pedidos.
 *
 * Las respuestas son JSON para la IA: textos cortos, precios ya formateados y nunca datos de otros clientes.
 */
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { checkoutSchema, normalizePhone, type CheckoutInput } from "@/lib/checkout-schema";
import { COURIER_NAME, methodCourier, type Courier, type CourierAgency, type CourierTracking } from "@/lib/couriers";
import { emailImageSrc, WHATSAPP_IMAGE_WIDTH } from "@/lib/email-images";
import { formatPrice } from "@/lib/money";
import { STATUS_INFO, WALLET_PROOF_WINDOW_HOURS } from "@/lib/order-status";
import { shippingOptions, type DistrictInfo, type ShippingMethodInfo } from "@/lib/shipping";
import { matchesAllWords, normalizeText } from "@/lib/slug";
import type { Db } from "../db/client";
import { orders } from "../db/schema";
import type { ImageRef, ProductCard, StoreProduct } from "./catalog";
import type { SiteSettings } from "./content";
import { CARD_PAYMENT_WINDOW_MINUTES, findOrderIdForTracking, getOrderForCustomer, getOrderTracking } from "./orders";

export type BotContext = { waId: string; name: string | null };

export type PlacedOrder =
  | { ok: true; orderId: string; number: number; totalCents: number }
  | { ok: false; message: string };

/** Lo que las herramientas leen. En producción, las lecturas cacheadas de la tienda (`_data.ts`). */
export type BotData = {
  db: Db;
  /** Base de los enlaces (dominio de producción). */
  baseUrl: string;
  /** Culqi tiene llaves (la tarjeta además tiene que estar prendida en Ajustes). */
  cardConfigured: boolean;
  productCards(): Promise<ProductCard[]>;
  product(slug: string): Promise<StoreProduct | null>;
  shipping(): Promise<{ methods: ShippingMethodInfo[]; limaDistricts: { ubigeo: string; name: string; priceCents: number }[] }>;
  /** [ubigeo, distrito, provincia, departamento][] */
  districts(): Promise<[string, string, string, string][]>;
  settings(): Promise<SiteSettings>;
  agencies(courier: Courier): Promise<CourierAgency[]>;
  courierTracking(courier: Courier, number: string, code: string): Promise<CourierTracking | null>;
  /** Crea el pedido igual que el checkout (forma de pago, límites, stock, avisos). */
  placeOrder(input: CheckoutInput): Promise<PlacedOrder>;
  /** Guarda la captura del pago con Yape/Plin igual que /pedido/[id] (pasa a "por verificar" y avisa al equipo). */
  submitPaymentProof(orderId: string, image: Buffer): Promise<{ ok: true } | { ok: false; message: string }>;
};

export type ToolDefinition = { name: string; description: string; input_schema: Record<string, unknown> };
export type ToolResult = Record<string, unknown> | { error: string };

const MAX_RESULTS = 10;
/** Con pocas unidades se dice cuántas quedan; con más, solo "disponible" (no se publica el inventario). */
const FEW_LEFT = 3;

const str = (max: number) => z.string().trim().min(1).max(max);
const soles = (cents: number) => formatPrice(cents);
const norm = (value: string) => normalizeText(value).replace(/\s+/g, " ").trim();

// ─── Definiciones (lo que ve la IA) ──────────────────────────────────────────

export const BOT_TOOLS: ToolDefinition[] = [
  {
    name: "buscar_productos",
    description:
      "Busca prendas con stock en el catálogo de la tienda. Devuelve nombre, precio, promoción, colores con stock, tallas (de todos los colores juntos), el enlace y una foto (`foto`, del color buscado o la de portada). " +
      "Con color o talla, solo devuelve las prendas que tienen esa combinación con stock y en `con_stock_para_lo_pedido` qué tallas hay en cada color que coincide. " +
      "Úsala para cualquier pregunta de productos, precios o disponibilidad. Sin filtros devuelve los destacados.",
    input_schema: {
      type: "object",
      properties: {
        texto: { type: "string", description: "Lo que busca el cliente: tipo de prenda, modelo o corte (ej. 'baggy', 'polo oversize')." },
        categoria: { type: "string", description: "Categoría o corte (ej. 'pantalones', 'hoodie', 'slim fit')." },
        color: { type: "string" },
        talla: { type: "string", description: "Ej. 'M', 'L', '30'." },
        precio_maximo: { type: "number", description: "En soles." },
        solo_ofertas: { type: "boolean", description: "Solo prendas con promoción o rebaja." },
      },
    },
  },
  {
    name: "ver_producto",
    description:
      "Detalle de una prenda: descripción, guía de tallas, y cada color con sus fotos, tallas, precio y disponibilidad. " +
      "Úsala antes de confirmar color y talla de un pedido.",
    input_schema: {
      type: "object",
      properties: { producto: { type: "string", description: "El campo `producto` que devolvió buscar_productos (o el nombre)." } },
      required: ["producto"],
    },
  },
  {
    name: "opciones_de_envio",
    description:
      "Formas de entrega y su precio para un distrito del Perú: delivery en Lima, envío a agencia de Shalom u Olva (con las agencias del distrito) o recojo en tienda.",
    input_schema: {
      type: "object",
      properties: {
        distrito: { type: "string" },
        provincia: { type: "string", description: "Si el distrito se repite en otras provincias." },
        departamento: { type: "string" },
      },
      required: ["distrito"],
    },
  },
  {
    name: "estado_pedido",
    description:
      "Estado de un pedido de la web. Con el número de pedido, su estado y el seguimiento del envío; si el pedido es de este mismo celular, también el detalle, el enlace " +
      "y, si falta pagar con Yape o Plin, el QR. " +
      "Sin número, los últimos pedidos hechos con este celular.",
    input_schema: { type: "object", properties: { numero: { type: "integer", description: "Número de pedido, ej. 1024." } } },
  },
  {
    name: "crear_pedido",
    description:
      "Crea el pedido (aparta el stock) y devuelve cómo pagar: con tarjeta, el enlace de pago; con Yape o Plin, el QR para mandárselo al cliente. " +
      "Solo después de que el cliente confirme prendas, color, talla, cantidad, entrega, nombre, email y documento. " +
      "Para la entrega usa un `metodo` y, si corresponde, el distrito y la agencia que devolvió opciones_de_envio.",
    input_schema: {
      type: "object",
      properties: {
        prendas: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          items: {
            type: "object",
            properties: {
              producto: { type: "string", description: "El `producto` de buscar_productos o ver_producto." },
              color: { type: "string" },
              talla: { type: "string" },
              cantidad: { type: "integer", minimum: 1, maximum: 10 },
              piezas: {
                type: "array",
                description: "Solo conjuntos: color y talla de cada pieza, en el orden de ver_producto.",
                items: { type: "object", properties: { color: { type: "string" }, talla: { type: "string" } } },
              },
            },
            required: ["producto", "cantidad"],
          },
        },
        cliente: {
          type: "object",
          properties: {
            nombre: { type: "string", description: "Nombre y apellido." },
            email: { type: "string", description: "Ahí le llegan la confirmación y el comprobante." },
            tipo_documento: { type: "string", enum: ["dni", "ce", "pasaporte"] },
            numero_documento: { type: "string" },
            celular: { type: "string", description: "Solo si no es el de este WhatsApp." },
          },
          required: ["nombre", "email", "tipo_documento", "numero_documento"],
        },
        entrega: {
          type: "object",
          properties: {
            metodo: { type: "string", description: "El `metodo` de opciones_de_envio." },
            distrito: { type: "string" },
            provincia: { type: "string" },
            departamento: { type: "string" },
            direccion: { type: "string", description: "Delivery: calle, número, dpto." },
            referencia: { type: "string" },
            agencia_id: { type: "string", description: "Envío a agencia: el `agencia_id` de opciones_de_envio." },
          },
          required: ["metodo"],
        },
        pago: {
          type: "string",
          enum: ["tarjeta", "yape_plin"],
          description: "tarjeta: se paga en el enlace del pedido. yape_plin: con el QR; la captura la manda por este chat (o la sube en el enlace).",
        },
        comprobante: {
          type: "object",
          properties: { tipo: { type: "string", enum: ["boleta", "factura"] }, ruc: { type: "string" }, razon_social: { type: "string" } },
        },
        cupon: { type: "string" },
        nota: { type: "string", description: "Indicaciones del cliente para la tienda." },
      },
      required: ["prendas", "cliente", "entrega", "pago"],
    },
  },
  {
    name: "registrar_captura_de_pago",
    description:
      "Guarda la captura del pago con Yape o Plin que el cliente mandó por este chat, para un pedido suyo (hecho con este celular) que espera el pago. " +
      "Antes mira la imagen: que sea un pago de Yape o Plin y que el monto coincida con el total del pedido; si no, pregúntale. " +
      "El pedido pasa a «Pago por verificar» y el equipo confirma el pago.",
    input_schema: {
      type: "object",
      properties: {
        numero: { type: "integer", description: "Número del pedido." },
        captura: { type: "string", description: "La referencia de la imagen que mandó el cliente (foto_…)." },
      },
      required: ["numero", "captura"],
    },
  },
  {
    name: "info_tienda",
    description: "Datos de la tienda: dirección y horario, formas de pago, políticas de envío y de cambios, preguntas frecuentes, promociones vigentes y redes.",
    input_schema: { type: "object", properties: {} },
  },
];

// ─── Entrada de cada herramienta ─────────────────────────────────────────────

const searchInput = z.object({
  texto: z.string().trim().max(100).optional(),
  categoria: z.string().trim().max(60).optional(),
  color: z.string().trim().max(40).optional(),
  talla: z.string().trim().max(10).optional(),
  precio_maximo: z.number().positive().max(100_000).optional(),
  solo_ofertas: z.boolean().optional(),
});

const productInput = z.object({ producto: str(200) });

const shippingInput = z.object({ distrito: str(80), provincia: z.string().trim().max(80).optional(), departamento: z.string().trim().max(80).optional() });

const statusInput = z.object({ numero: z.coerce.number().int().positive().max(100_000_000).optional() });

/** Como en /pedido/[id]: una captura de pantalla pesa mucho menos. */
const MAX_PROOF_BYTES = 4 * 1024 * 1024;
/**
 * La IA pasa la referencia de la foto (foto_…) y la API del bot la cambia por la imagen antes de llamar aquí. Si llega
 * el texto, la API no encontró esa foto en el chat.
 */
const proofInput = z.object({
  numero: z.coerce.number().int().positive().max(100_000_000),
  captura: z.union([
    z.object({ mime_type: z.string().max(100), base64: z.string().min(1).max(Math.ceil((MAX_PROOF_BYTES * 4) / 3) + 4) }),
    z.string().max(100),
  ]),
});

const pick = z.object({ color: z.string().trim().max(60).optional(), talla: z.string().trim().max(20).optional() });
const orderInput = z.object({
  prendas: z
    .array(pick.extend({ producto: str(200), cantidad: z.coerce.number().int().min(1).max(10), piezas: z.array(pick).max(4).optional() }))
    .min(1)
    .max(10),
  cliente: z.object({
    nombre: z.string().trim().max(120),
    email: z.string().trim().max(200),
    tipo_documento: z.enum(["dni", "ce", "pasaporte"]),
    numero_documento: z.string().trim().max(20),
    celular: z.string().trim().max(20).optional(),
  }),
  entrega: z.object({
    metodo: str(60),
    distrito: z.string().trim().max(80).optional(),
    provincia: z.string().trim().max(80).optional(),
    departamento: z.string().trim().max(80).optional(),
    direccion: z.string().trim().max(200).optional(),
    referencia: z.string().trim().max(200).optional(),
    agencia_id: z.coerce.string().trim().max(9).optional(),
  }),
  pago: z.enum(["tarjeta", "yape_plin"]),
  comprobante: z.object({ tipo: z.enum(["boleta", "factura"]), ruc: z.string().trim().max(11).optional(), razon_social: z.string().trim().max(160).optional() }).optional(),
  cupon: z.string().trim().max(40).optional(),
  nota: z.string().trim().max(500).optional(),
});

/** Corre una herramienta. Lo que no se puede hacer vuelve como `{ error }`, con un texto que la IA le explica al cliente. */
export async function runBotTool(data: BotData, name: string, rawInput: unknown, context: BotContext): Promise<ToolResult> {
  const input = rawInput ?? {};
  switch (name) {
    case "buscar_productos":
      return withInput(searchInput, input, (i) => searchProducts(data, i));
    case "ver_producto":
      return withInput(productInput, input, (i) => describeProduct(data, i.producto));
    case "opciones_de_envio":
      return withInput(shippingInput, input, (i) => shippingFor(data, i));
    case "estado_pedido":
      return withInput(statusInput, input, (i) => orderStatus(data, i.numero, context));
    case "crear_pedido":
      return withInput(orderInput, input, (i) => createOrder(data, i, context));
    case "registrar_captura_de_pago":
      return withInput(proofInput, input, (i) => registerPaymentProof(data, i, context));
    case "info_tienda":
      return storeInfo(data);
    default:
      return { error: `La herramienta ${name} no existe.` };
  }
}

async function withInput<T>(schema: z.ZodType<T>, raw: unknown, run: (input: T) => Promise<ToolResult>): Promise<ToolResult> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { error: `Datos inválidos en ${issue.path.join(".") || "la consulta"}: ${issue.message}` };
  }
  return run(parsed.data);
}

// ─── Catálogo ────────────────────────────────────────────────────────────────

function productUrl(data: BotData, slug: string, colorSlug?: string) {
  return `${data.baseUrl}/product/${slug}${colorSlug ? `?color=${encodeURIComponent(colorSlug)}` : ""}`;
}

/** Foto para WhatsApp: en JPEG (no acepta WebP), por /api/email-image. */
function photo(data: BotData, path: string | null | undefined) {
  return path ? emailImageSrc(path, data.baseUrl, WHATSAPP_IMAGE_WIDTH) : undefined;
}

function photos(data: BotData, images: ImageRef[] | undefined, max: number) {
  const list = (images ?? []).slice(0, max).map((image) => photo(data, image.path)!);
  return list.length ? list : undefined;
}

function promoText(promo: { name: string; quantity: number; bundlePriceCents: number } | null) {
  return promo ? `${promo.quantity} x ${soles(promo.bundlePriceCents)} (${promo.name})` : undefined;
}

function cardText(card: ProductCard) {
  return [card.name, card.category.name, card.fit?.name ?? "", ...card.colors.map((c) => c.name)].join(" ");
}

export async function searchProducts(data: BotData, input: z.infer<typeof searchInput>): Promise<ToolResult> {
  const cards = (await data.productCards()).filter((c) => c.inStock);
  let found = cards;
  if (input.categoria) {
    const q = norm(input.categoria);
    // "pantalones" encuentra PANTALONES y "polos" encuentra POLO.
    found = found.filter((c) =>
      [c.category.name, c.fit?.name]
        .filter((t): t is string => !!t)
        .some((t) => norm(t).includes(q) || q.includes(norm(t))),
    );
  }
  if (input.color) {
    const q = norm(input.color);
    found = found.filter((c) => c.colors.some((color) => color.inStock && norm(color.name).includes(q)));
  }
  if (input.talla) {
    const q = norm(input.talla);
    found = found.filter((c) => c.sizes.some((s) => norm(s) === q));
  }
  if (input.precio_maximo) found = found.filter((c) => c.priceCents <= Math.round(input.precio_maximo! * 100));
  if (input.solo_ofertas) found = found.filter((c) => c.promotion || (c.compareAtPriceCents ?? 0) > c.priceCents);
  if (input.texto) {
    const all = found.filter((c) => matchesAllWords(cardText(c), input.texto!));
    // Si ninguna tiene todas las palabras, las que tienen más ("jean negro baggy" → los baggy negros primero).
    found = all.length ? all : rankByWords(found, input.texto);
  }
  const noFilters = !input.texto && !input.categoria && !input.color && !input.talla && !input.precio_maximo && !input.solo_ofertas;
  if (noFilters) found = [...found].sort((a, b) => Number(b.isFeatured) - Number(a.isFeatured));

  const colorQuery = input.color ? norm(input.color) : null;
  const sizeQuery = input.talla ? norm(input.talla) : null;
  // La tarjeta junta las tallas de todos los colores: "negro en 30" se confirma con las variantes.
  const picked = colorQuery || sizeQuery ? await withCombos(data, found, colorQuery, sizeQuery) : found.slice(0, MAX_RESULTS).map((card) => ({ card, combos: null }));
  const productos = picked.map(({ card, combos }) => {
    const color = colorQuery ? card.colors.find((c) => c.inStock && norm(c.name).includes(colorQuery)) : undefined;
    return {
      producto: card.slug,
      nombre: card.name,
      categoria: card.category.name,
      corte: card.fit?.name,
      precio: `${card.hasPriceRange ? "desde " : ""}${soles(card.priceCents)}`,
      precio_antes: card.compareAtPriceCents && card.compareAtPriceCents > card.priceCents ? soles(card.compareAtPriceCents) : undefined,
      promocion: promoText(card.promotion),
      conjunto: card.outfit ? true : undefined,
      colores: card.colors.filter((c) => c.inStock).map((c) => c.name),
      tallas_entre_todos_los_colores: card.sizes,
      con_stock_para_lo_pedido: combos ?? undefined,
      url: productUrl(data, card.slug, color?.slug),
      foto: photo(data, color?.image ?? card.image?.path),
    };
  });
  if (!productos.length) {
    const categories = [...new Set(cards.map((c) => c.category.name))];
    return { total: 0, productos: [], nota: "No hay prendas con stock que coincidan.", categorias_con_stock: categories };
  }
  return {
    total: colorQuery || sizeQuery ? picked.length : found.length,
    mostrando: productos.length,
    productos,
    nota: colorQuery || sizeQuery ? undefined : "Las tallas son las de todos los colores juntos: para saber qué tallas hay en un color, busca con ese color o usa ver_producto.",
  };
}

type Combo = { color: string; tallas: string[] };

/**
 * Las prendas que tienen stock en el color y la talla pedidos a la vez, con las tallas de cada color que coincide. Lee la
 * ficha (en caché) de a pocas y para al juntar `MAX_RESULTS`. Los conjuntos y lo que no tiene ficha quedan como dice
 * la tarjeta.
 */
async function withCombos(data: BotData, cards: ProductCard[], color: string | null, size: string | null) {
  const out: { card: ProductCard; combos: Combo[] | null }[] = [];
  for (let i = 0; i < cards.length && out.length < MAX_RESULTS; i += 5) {
    const batch = await Promise.all(
      cards.slice(i, i + 5).map(async (card) => {
        if (card.outfit) return { card, combos: null };
        const product = await data.product(card.slug);
        if (!product || product.kind === "outfit") return { card, combos: null };
        const combos = stockCombos(product, color, size);
        return combos.length ? { card, combos } : null;
      }),
    );
    for (const hit of batch) if (hit && out.length < MAX_RESULTS) out.push(hit);
  }
  return out;
}

function stockCombos(options: Options, color: string | null, size: string | null): Combo[] {
  return options.colors
    .filter((c) => !color || norm(c.name).includes(color))
    .map((c) => ({
      color: c.name,
      tallas: options.sizes
        .filter((s) => !size || norm(s.label) === size)
        .filter((s) => options.variants.some((v) => v.colorId === c.id && v.sizeId === s.id && v.stock > 0))
        .map((s) => s.label),
    }))
    .filter((c) => c.tallas.length);
}

function rankByWords(cards: ProductCard[], text: string): ProductCard[] {
  const words = norm(text)
    .split(" ")
    .filter((w) => w.length >= 3);
  return cards
    .map((card) => ({ card, score: words.filter((w) => norm(cardText(card)).includes(w)).length }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.card);
}

/** El producto por su slug o, si no existe, por el nombre más parecido. */
async function findProduct(data: BotData, query: string): Promise<StoreProduct | null> {
  const slug = query.trim().toLowerCase();
  if (/^[a-z0-9-]+$/.test(slug)) {
    const product = await data.product(slug);
    if (product) return product;
  }
  const cards = await data.productCards();
  const exact = cards.find((c) => norm(c.name) === norm(query));
  const match = exact ?? cards.find((c) => matchesAllWords(c.name, query)) ?? rankByWords(cards, query)[0];
  return match ? data.product(match.slug) : null;
}

function availability(stock: number) {
  if (stock <= 0) return "agotada";
  if (stock <= FEW_LEFT) return `quedan ${stock}`;
  return "disponible";
}

type Options = { colors: { id: string; slug: string; name: string; images?: ImageRef[] }[]; sizes: { id: string; label: string }[]; variants: { id: string; colorId: string; sizeId: string; priceCents: number; compareAtPriceCents: number | null; stock: number }[] };

/** Cada color con sus fotos y tallas (precio solo si cambia entre tallas). */
function optionsTable(data: BotData, options: Options, photosPerColor: number) {
  const base = Math.min(...options.variants.map((v) => v.priceCents));
  return options.colors
    .map((color) => {
      const tallas = options.sizes.flatMap((size) => {
        const v = options.variants.find((x) => x.colorId === color.id && x.sizeId === size.id);
        if (!v) return [];
        return [{ talla: size.label, disponibilidad: availability(v.stock), precio: v.priceCents !== base ? soles(v.priceCents) : undefined }];
      });
      return { color: color.name, fotos: photos(data, color.images, photosPerColor), tallas };
    })
    .filter((c) => c.tallas.length);
}

function clip(text: string | null | undefined, max: number) {
  if (!text) return undefined;
  const clean = text.replace(/\s+\n/g, "\n").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

export async function describeProduct(data: BotData, query: string): Promise<ToolResult> {
  const product = await findProduct(data, query);
  if (!product) return { error: `No encontré "${query}" en el catálogo publicado. Búscalo con buscar_productos.` };
  const common = {
    producto: product.slug,
    nombre: product.name,
    categoria: product.category.name,
    corte: product.fit?.name,
    descripcion: clip(product.description, 700),
    url: productUrl(data, product.slug),
  };
  if (product.kind === "outfit") {
    return {
      ...common,
      tipo: "conjunto",
      precio: soles(product.priceCents),
      precio_por_separado: product.compareAtPriceCents ? soles(product.compareAtPriceCents) : undefined,
      fotos: photos(data, product.images, 2),
      piezas: product.pieces.map((piece, i) => ({
        orden: i + 1,
        pieza: piece.label,
        nombre: piece.name,
        guia_de_tallas: clip(piece.sizeGuide, 400),
        colores: optionsTable(data, piece, 1),
      })),
      nota: "Para pedirlo, en crear_pedido manda `piezas` con color y talla de cada pieza en este orden.",
    };
  }
  const prices = product.variants.map((v) => v.priceCents);
  const compare = product.variants.map((v) => v.compareAtPriceCents ?? 0);
  return {
    ...common,
    precio: `${Math.min(...prices) !== Math.max(...prices) ? "desde " : ""}${soles(Math.min(...prices))}`,
    precio_antes: Math.max(...compare) > Math.min(...prices) ? soles(Math.max(...compare)) : undefined,
    promocion: promoText(product.promotion),
    guia_de_tallas: clip(product.sizeGuide, 600),
    colores: optionsTable(data, product, 2),
  };
}

/** La variante de un color y una talla (si el producto tiene uno solo, se puede omitir). */
function resolveVariant(options: Options, color: string | undefined, talla: string | undefined, label: string): { id: string } | { error: string } {
  const pickOne = <T extends { name?: string; label?: string }>(list: T[], value: string | undefined, kind: string): T | { error: string } => {
    if (!value) return list.length === 1 ? list[0] : { error: `Falta el ${kind} de ${label}. Opciones: ${list.map((x) => x.name ?? x.label).join(", ")}.` };
    const q = norm(value);
    const found = list.find((x) => norm(x.name ?? x.label ?? "") === q) ?? list.find((x) => norm(x.name ?? x.label ?? "").includes(q));
    return found ?? { error: `${label} no viene en ${kind} "${value}". Opciones: ${list.map((x) => x.name ?? x.label).join(", ")}.` };
  };
  const c = pickOne(options.colors, color, "color");
  if ("error" in c) return c;
  const s = pickOne(options.sizes, talla, "talla");
  if ("error" in s) return s;
  const variant = options.variants.find((v) => v.colorId === c.id && v.sizeId === s.id);
  if (!variant) return { error: `${label} no viene en ${c.name} talla ${s.label}.` };
  if (variant.stock <= 0) return { error: `${label} en ${c.name} talla ${s.label} está agotada.` };
  return { id: variant.id };
}

// ─── Envíos ──────────────────────────────────────────────────────────────────

type DistrictQuery = { distrito: string; provincia?: string; departamento?: string };

/** El distrito por nombre. Si hay varios con ese nombre (San Isidro, Santa Rosa…), la lista para elegir. */
async function findDistrict(data: BotData, q: DistrictQuery): Promise<{ district: DistrictInfo } | { choices: string[] } | { error: string }> {
  const [all, shipping] = await Promise.all([data.districts(), data.shipping()]);
  const name = norm(q.distrito);
  const inPlace = (row: [string, string, string, string]) =>
    (!q.provincia || norm(row[2]).includes(norm(q.provincia))) && (!q.departamento || norm(row[3]).includes(norm(q.departamento)));
  let rows = all.filter((r) => norm(r[1]) === name && inPlace(r));
  if (!rows.length) rows = all.filter((r) => norm(r[1]).includes(name) && inPlace(r));
  if (!rows.length) return { error: `No encontré el distrito "${q.distrito}". Pide el distrito, la provincia y el departamento.` };
  // Un distrito de Lima con delivery gana: "San Isidro" casi siempre es el de Lima.
  const withDelivery = rows.filter((r) => shipping.limaDistricts.some((d) => d.ubigeo === r[0]));
  if (rows.length > 1 && withDelivery.length === 1 && !q.provincia && !q.departamento) rows = withDelivery;
  if (rows.length > 1) return { choices: rows.slice(0, 10).map((r) => `${r[1]}, ${r[2]}, ${r[3]}`) };
  const [ubigeo, districtName, province, department] = rows[0];
  const price = shipping.limaDistricts.find((d) => d.ubigeo === ubigeo)?.priceCents ?? null;
  return { district: { ubigeo, name: districtName, province, department, deliveryPriceCents: price } };
}

export async function shippingFor(data: BotData, q: DistrictQuery): Promise<ToolResult> {
  const found = await findDistrict(data, q);
  if ("error" in found) return found;
  if ("choices" in found) return { error: "Hay varios distritos con ese nombre: pregunta cuál es.", opciones: found.choices };
  const { district } = found;
  const [{ methods }, settings] = await Promise.all([data.shipping(), data.settings()]);
  const opciones = await Promise.all(
    shippingOptions(methods, district).map(async (option) => {
      const courier = methodCourier(option);
      const base = {
        metodo: option.slug,
        nombre: option.name,
        precio: option.kind === "agency" ? "el flete se paga al recoger en la agencia" : option.priceCents ? soles(option.priceCents) : "gratis",
        descripcion: option.description ?? undefined,
        detalles: option.details.length ? option.details : undefined,
        pago_contra_entrega: option.paymentOnDelivery || undefined,
      };
      if (option.kind === "lima_delivery") return { ...base, pide: "dirección y referencia" };
      if (option.kind === "store_pickup") {
        const store = settings.store;
        return { ...base, tienda: store ? { nombre: store.name, direccion: store.address, horario: hoursText(store.hours) } : undefined };
      }
      if (!courier) return base;
      const list = await data.agencies(courier);
      if (!list.length) return { ...base, pide: `el nombre de la agencia de ${COURIER_NAME[courier]} donde recoge (la lista no está disponible ahora)` };
      const here = list.filter((a) => a.ubigeo === district.ubigeo);
      const near = here.length ? here : list.filter((a) => norm(a.province) === norm(district.province));
      return {
        ...base,
        pide: "agencia_id",
        agencias: near.slice(0, 8).map((a) => ({ agencia_id: a.id, nombre: a.name, direccion: a.address, distrito: a.district, horario: a.hours ?? undefined })),
        nota: here.length ? undefined : near.length ? "No hay agencia en ese distrito: estas son de la misma provincia." : "No hay agencias en esa provincia.",
      };
    }),
  );
  return { distrito: `${district.name}, ${district.province}, ${district.department}`, opciones };
}

function hoursText(hours: { day: string; open: string; close: string; closed: boolean }[]) {
  return hours.map((h) => `${h.day}: ${h.closed ? "cerrado" : `${h.open}–${h.close}`}`).join("; ");
}

// ─── Pedidos ─────────────────────────────────────────────────────────────────

/** El celular de este chat como lo guarda la tienda (9 dígitos si es de Perú). */
export function chatPhone(waId: string): string {
  return normalizePhone(waId);
}

const limaDate = (date: Date) =>
  new Intl.DateTimeFormat("es-PE", { timeZone: "America/Lima", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(date);

export async function orderStatus(data: BotData, number: number | undefined, context: BotContext): Promise<ToolResult> {
  const phone = chatPhone(context.waId);
  if (!number) {
    const rows = await data.db
      .select({ id: orders.id, number: orders.number, status: orders.status, createdAt: orders.createdAt, totalCents: orders.totalCents })
      .from(orders)
      .where(eq(orders.phone, phone))
      .orderBy(desc(orders.createdAt))
      .limit(5);
    if (!rows.length) return { pedidos: [], nota: "No hay pedidos hechos con este celular. Pide el número de pedido (está en el correo de confirmación)." };
    // Son del mismo celular que escribe: el enlace (para pagar o ver el detalle) es suyo.
    return {
      pedidos: rows.map((r) => ({
        numero: r.number,
        estado: STATUS_INFO[r.status].customerLabel,
        fecha: limaDate(r.createdAt),
        total: soles(r.totalCents),
        enlace: `${data.baseUrl}/pedido/${r.id}`,
      })),
    };
  }

  const tracking = await getOrderTracking(data.db, number);
  if (!tracking) return { error: `No existe el pedido ${number}.` };
  const { order, courierGuide } = tracking;
  const envio = courierGuide ? await data.courierTracking(courierGuide.courier, courierGuide.number, courierGuide.code) : null;
  const result: Record<string, unknown> = {
    numero: order.number,
    estado: STATUS_INFO[order.status].customerLabel,
    fecha: limaDate(order.createdAt),
    entrega: order.shippingMethodName,
    historial: order.history.map((h) => ({ estado: STATUS_INFO[h.status].customerLabel, fecha: limaDate(h.at) })),
    seguimiento: envio
      ? { entregado: envio.delivered, estimado: envio.eta ?? undefined, pasos: envio.steps.slice(-5).map((s) => `${s.date} ${s.label}`) }
      : undefined,
  };

  // Solo quien escribe desde el celular del pedido ve el detalle (el número de pedido es correlativo).
  const id = await findOrderIdForTracking(data.db, number, phone);
  const detail = id ? await getOrderForCustomer(data.db, id) : null;
  if (!detail) return { ...result, nota: "El detalle solo se da si escribe desde el celular del pedido; si no, está en el enlace de su correo." };
  // Falta pagar con Yape/Plin: el QR para mandárselo otra vez si lo pide.
  const qr = detail.paymentMethod === "yape_plin" && order.status === "pendiente" ? photo(data, (await data.settings()).payments.walletQr || null) : undefined;
  return {
    ...result,
    total: soles(detail.totalCents),
    pago: detail.paymentMethod === "tarjeta" ? "tarjeta" : detail.paymentMethod === "yape_plin" ? "Yape/Plin" : detail.paymentMethod,
    prendas: detail.items.map((i) => `${i.quantity} × ${i.productName} ${i.colorName ?? ""} ${i.sizeLabel ?? ""}`.replace(/\s+/g, " ").trim()),
    enlace: `${data.baseUrl}/pedido/${detail.id}`,
    yape_plin: qr ? { qr, como_pagar: `Que pague exactamente ${soles(detail.totalCents)} con el QR y te mande aquí la captura.` } : undefined,
  };
}

export async function createOrder(data: BotData, input: z.infer<typeof orderInput>, context: BotContext): Promise<ToolResult> {
  // Prendas: color y talla por nombre → variante (o conjunto con las de sus piezas).
  const items: CheckoutInput["items"] = [];
  for (const line of input.prendas) {
    const product = await findProduct(data, line.producto);
    if (!product) return { error: `No encontré "${line.producto}" en el catálogo publicado.` };
    if (product.kind === "outfit") {
      const picks = line.piezas ?? [];
      const variantIds: string[] = [];
      for (const [i, piece] of product.pieces.entries()) {
        const choice: { color?: string; talla?: string } = picks[i] ?? {};
        const variant = resolveVariant(piece, choice.color, choice.talla, `${piece.label} (${piece.name})`);
        if ("error" in variant) return variant;
        variantIds.push(variant.id);
      }
      items.push({ outfitId: product.id, variantIds, quantity: line.cantidad });
    } else {
      const variant = resolveVariant(product, line.color, line.talla, product.name);
      if ("error" in variant) return variant;
      items.push({ variantId: variant.id, quantity: line.cantidad });
    }
  }

  // Entrega: el distrito por nombre (delivery) o la agencia elegida (su distrito lo pone la agencia).
  const { entrega } = input;
  let ubigeo: string | undefined;
  if (entrega.distrito) {
    const found = await findDistrict(data, { ...entrega, distrito: entrega.distrito });
    if ("error" in found) return found;
    if ("choices" in found) return { error: "Hay varios distritos con ese nombre: pregunta cuál es.", opciones: found.choices };
    ubigeo = found.district.ubigeo;
  }

  const parsed = checkoutSchema.safeParse({
    name: input.cliente.nombre,
    phone: input.cliente.celular || chatPhone(context.waId),
    email: input.cliente.email,
    documentType: input.cliente.tipo_documento,
    documentNumber: input.cliente.numero_documento,
    invoiceType: input.comprobante?.tipo ?? "boleta",
    ruc: input.comprobante?.ruc,
    businessName: input.comprobante?.razon_social,
    shippingMethod: entrega.metodo,
    ubigeo,
    address: entrega.direccion,
    addressReference: entrega.referencia,
    agencyId: entrega.agencia_id,
    paymentMethod: input.pago,
    note: input.nota,
    couponCode: input.cupon,
    items,
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { error: `${FIELD_NAMES[String(issue.path[0])] ?? "Dato"}: ${issue.message}` };
  }

  const placed = await data.placeOrder(parsed.data);
  if (!placed.ok) return { error: placed.message };
  const link = `${data.baseUrl}/pedido/${placed.orderId}`;
  const total = soles(placed.totalCents);
  if (input.pago === "tarjeta") {
    return {
      numero: placed.number,
      total,
      enlace_de_pago: link,
      como_pagar: `Paga con tarjeta en el enlace. Si no se paga en ${CARD_PAYMENT_WINDOW_MINUTES} minutos, el pedido se anula y las prendas vuelven a la venta.`,
      nota: "Mándale al cliente el enlace completo tal cual. Le llega también la confirmación al correo.",
    };
  }
  const { payments } = await data.settings();
  const qr = photo(data, payments.walletQr || null);
  return {
    numero: placed.number,
    total,
    enlace_de_pago: link,
    yape_plin: { qr, titular: payments.walletName || undefined, indicaciones: payments.walletDescription || undefined },
    como_pagar:
      `${qr ? "Mándale la foto del QR (`yape_plin.qr`)" : "El QR está en el enlace del pedido"} para que pague exactamente ${total} con Yape o Plin, ` +
      `y que te mande aquí la captura del pago (o que la suba en el enlace). Sin captura, el pedido se anula a las ${WALLET_PROOF_WINDOW_HOURS} horas.`,
    nota: "Mándale también el enlace completo tal cual (ahí ve su pedido). Le llega la confirmación al correo.",
  };
}

export async function registerPaymentProof(data: BotData, input: z.infer<typeof proofInput>, context: BotContext): Promise<ToolResult> {
  if (typeof input.captura === "string") {
    return { error: "No encontré esa imagen en el chat. Pídele al cliente que mande la captura del pago otra vez." };
  }
  // Solo pedidos de este mismo celular: el número de pedido es correlativo.
  const orderId = await findOrderIdForTracking(data.db, input.numero, chatPhone(context.waId));
  if (!orderId) {
    return { error: `El pedido ${input.numero} no se hizo con este celular. Que suba la captura en el enlace de su pedido (está en su correo) o pásalo con una persona.` };
  }
  const image = Buffer.from(input.captura.base64, "base64");
  if (!image.length || image.length > MAX_PROOF_BYTES) return { error: "La imagen es muy pesada. Pídele la captura de pantalla del pago." };
  const result = await data.submitPaymentProof(orderId, image);
  if (!result.ok) return { error: result.message };
  return {
    numero: input.numero,
    estado: STATUS_INFO.por_verificar.customerLabel,
    nota: "Captura guardada. Avísale que el equipo está verificando el pago y que le llega la confirmación al correo.",
  };
}

const FIELD_NAMES: Record<string, string> = {
  name: "Nombre",
  phone: "Celular",
  email: "Email",
  documentType: "Tipo de documento",
  documentNumber: "Documento",
  ruc: "RUC",
  businessName: "Razón social",
  shippingMethod: "Entrega",
  address: "Dirección",
  agencyId: "Agencia",
  agencyName: "Agencia",
  couponCode: "Cupón",
  items: "Prendas",
};

// ─── Tienda ──────────────────────────────────────────────────────────────────

export async function storeInfo(data: BotData): Promise<ToolResult> {
  const [settings, cards] = await Promise.all([data.settings(), data.productCards()]);
  const { store, contact, payments, productInfo, faqs, socials } = settings;
  const pagos = [
    data.cardConfigured && payments.culqiEnabled ? "tarjeta de crédito o débito (en el enlace del pedido)" : null,
    payments.walletEnabled ? "Yape o Plin con QR (al crear el pedido se le manda el QR, y la captura se recibe por este chat o en el enlace del pedido)" : null,
  ].filter(Boolean);
  const promos = new Map<string, string>();
  for (const card of cards) if (card.promotion) promos.set(card.promotion.id, promoText(card.promotion)!);
  return {
    web: data.baseUrl,
    tienda: store ? { nombre: store.name, direccion: store.address, horario: hoursText(store.hours), telefono: store.phone || undefined } : undefined,
    horario_de_atencion: contact.openingHours || undefined,
    email: contact.email || undefined,
    formas_de_pago: pagos,
    envios: productInfo.shipping,
    cambios_y_devoluciones: productInfo.returns,
    promociones: [...promos.values()],
    preguntas_frecuentes: faqs.slice(0, 12).map((f) => ({ pregunta: f.question, respuesta: clip(f.answer, 400) })),
    redes: socials.map((s) => `${s.name}: ${s.url}`),
    politicas: {
      envios: `${data.baseUrl}/politicas-de-envio`,
      cambios_y_devoluciones: `${data.baseUrl}/politicas-de-devolucion-y-cambio`,
      libro_de_reclamaciones: `${data.baseUrl}/libro-de-reclamaciones`,
    },
  };
}
