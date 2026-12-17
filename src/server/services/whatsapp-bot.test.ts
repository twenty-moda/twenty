import { describe, expect, it, vi } from "vitest";
import type { CheckoutInput } from "@/lib/checkout-schema";
import type { CourierAgency } from "@/lib/couriers";
import type { ShippingMethodInfo } from "@/lib/shipping";
import type { Db } from "../db/client";
import type { ProductCard, ProductDetail } from "./catalog";
import type { SiteSettings } from "./content";
import { BOT_TOOLS, chatPhone, runBotTool, type BotData } from "./whatsapp-bot";


/** Lo que devuelve una herramienta, para leerlo en los tests. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = Record<string, any>;

const ctx = { waId: "51999111222", name: "Ana" };

function card(over: Partial<ProductCard> & Pick<ProductCard, "slug" | "name">): ProductCard {
  return {
    id: over.slug,
    category: { slug: "pantalones", name: "PANTALONES" },
    fit: { slug: "baggy-jean", name: "BAGGY JEAN" },
    priceCents: 9000,
    compareAtPriceCents: null,
    hasPriceRange: false,
    image: null,
    hoverImage: null,
    colors: [
      { slug: "negro", name: "Negro", hex: null, inStock: true, image: null },
      { slug: "azul", name: "Azul", hex: null, inStock: false, image: null },
    ],
    sizes: ["30", "32"],
    inStock: true,
    isFeatured: false,
    promotion: null,
    position: 0,
    outfit: null,
    ...over,
  };
}

const cards: ProductCard[] = [
  card({ slug: "baggy-cruz", name: "Baggy Cruz", promotion: { id: "p1", name: "2 X 100", quantity: 2, bundlePriceCents: 10000 } }),
  card({ slug: "polo-boxy", name: "Polo Boxy", category: { slug: "polos", name: "POLO" }, fit: { slug: "boxi-fit", name: "BOXI FIT" }, priceCents: 4500, sizes: ["M", "L"], isFeatured: true }),
  card({ slug: "hoodie-agotado", name: "Hoodie Agotado", category: { slug: "hoodie", name: "HOODIE" }, inStock: false }),
];

const baggy: ProductDetail = {
  kind: "single",
  id: "prod-baggy",
  slug: "baggy-cruz",
  name: "Baggy Cruz",
  description: "Jean baggy con cruces bordadas.",
  sizeGuide: "30: cintura 76 cm",
  metaTitle: null,
  metaDescription: null,
  category: { slug: "pantalones", name: "PANTALONES" },
  fit: { slug: "baggy-jean", name: "BAGGY JEAN" },
  promotion: { id: "p1", name: "2 X 100", quantity: 2, bundlePriceCents: 10000 },
  colors: [
    { id: "c-negro", slug: "negro", name: "Negro", hex: null, images: [] },
    { id: "c-azul", slug: "azul", name: "Azul", hex: null, images: [] },
  ],
  sizes: [
    { id: "s-30", label: "30" },
    { id: "s-32", label: "32" },
  ],
  variants: [
    { id: "00000000-0000-4000-8000-000000000030", sku: "A", colorId: "c-negro", sizeId: "s-30", priceCents: 9000, compareAtPriceCents: null, stock: 10 },
    { id: "00000000-0000-4000-8000-000000000032", sku: "B", colorId: "c-negro", sizeId: "s-32", priceCents: 9000, compareAtPriceCents: null, stock: 2 },
    { id: "00000000-0000-4000-8000-000000000130", sku: "C", colorId: "c-azul", sizeId: "s-30", priceCents: 9000, compareAtPriceCents: null, stock: 0 },
  ],
};

const methods: ShippingMethodInfo[] = [
  { id: "m1", slug: "recojo-en-tienda", name: "Recojo en tienda", description: null, details: [], kind: "store_pickup", paymentOnDelivery: false },
  { id: "m2", slug: "delivery-lima", name: "Delivery Lima", description: "En 48 h", details: [], kind: "lima_delivery", paymentOnDelivery: false },
  { id: "m3", slug: "shalom", name: "Envío Shalom", description: null, details: [], kind: "agency", paymentOnDelivery: true },
];

const agencies: CourierAgency[] = [
  { id: "101", name: "Arequipa Centro", address: "Av. Goyeneche 101", hours: "L-S 9-18", department: "Arequipa", province: "Arequipa", district: "Arequipa", ubigeo: "040101", lat: null, lng: null },
  { id: "102", name: "Cayma", address: "Av. Cayma 5", hours: null, department: "Arequipa", province: "Arequipa", district: "Cayma", ubigeo: "040103", lat: null, lng: null },
];

const settings = {
  store: { name: "Tienda Gamarra", address: "Jr. Gamarra 123", phone: "", latitude: 0, longitude: 0, hours: [{ day: "Lunes", open: "09:00", close: "19:00", closed: false }] },
  contact: { whatsapp: "", whatsappMessage: "", whatsappFloat: true, phone: "", email: "hola@twenty.test", address: "", openingHours: "L-S 9 a 7" },
  payments: { culqiEnabled: true, walletEnabled: true, walletName: "Yape o Plin", walletDescription: "", walletQr: "" },
  productInfo: { shipping: ["Envío en 48 h en Lima"], returns: ["Cambios en 7 días"] },
  faqs: [{ question: "¿Hacen envíos?", answer: "Sí, a todo el Perú." }],
  socials: [{ name: "Instagram", url: "https://instagram.com/twenty" }],
} as unknown as SiteSettings;

function data(over: Partial<BotData> = {}): BotData {
  return {
    db: {} as Db,
    baseUrl: "https://tienda.test",
    cardConfigured: true,
    productCards: async () => cards,
    product: async (slug) => (slug === "baggy-cruz" ? baggy : null),
    shipping: async () => ({
      methods,
      limaDistricts: [
        { ubigeo: "140130", name: "Santiago De Surco", priceCents: 1200 },
        { ubigeo: "150120", name: "San Isidro", priceCents: 1000 },
      ],
    }),
    districts: async () => [
      ["140130", "Santiago De Surco", "Lima", "Lima"],
      ["040101", "Arequipa", "Arequipa", "Arequipa"],
      ["150120", "San Isidro", "Lima", "Lima"],
      ["200110", "San Isidro", "Huaura", "Lima"],
    ],
    settings: async () => settings,
    agencies: async () => agencies,
    courierTracking: async () => null,
    placeOrder: async () => ({ ok: true, orderId: "11111111-2222-3333-4444-555555555555", number: 1024, totalCents: 9000 }),
    submitPaymentProof: async () => ({ ok: true }),
    ...over,
  };
}

const run = (name: string, input: unknown, d = data()) => runBotTool(d, name, input, ctx) as Promise<Res>;

describe("definiciones", () => {
  it("nombres válidos para cualquier IA y esquemas de objeto", () => {
    for (const tool of BOT_TOOLS) {
      expect(tool.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      expect(tool.input_schema.type).toBe("object");
    }
  });
});

describe("buscar_productos", () => {
  it("por texto, con precio, promo, colores con stock y enlace", async () => {
    const res = await run("buscar_productos", { texto: "baggy" });
    expect(res.total).toBe(1);
    expect(res.productos[0]).toMatchObject({
      producto: "baggy-cruz",
      precio: "S/ 90",
      promocion: "2 x S/ 100 (2 X 100)",
      colores: ["Negro"],
      tallas_entre_todos_los_colores: ["30", "32"],
      url: "https://tienda.test/product/baggy-cruz",
    });
  });

  it("color y talla juntos: solo si esa combinación tiene stock, con las tallas de ese color", async () => {
    // Azul viene en 30 pero agotada; Negro sí tiene 30.
    expect((await run("buscar_productos", { texto: "cruz", color: "azul", talla: "30" })).total).toBe(0);
    const negro = await run("buscar_productos", { texto: "cruz", color: "negro" });
    expect(negro.productos[0].con_stock_para_lo_pedido).toEqual([{ color: "Negro", tallas: ["30", "32"] }]);
    const talla = await run("buscar_productos", { texto: "cruz", talla: "32" });
    expect(talla.productos[0].con_stock_para_lo_pedido).toEqual([{ color: "Negro", tallas: ["32"] }]);
  });

  it("filtra por categoría en plural, talla, precio y color (el enlace abre ese color)", async () => {
    expect((await run("buscar_productos", { categoria: "polos" })).productos.map((p: Res) => p.producto)).toEqual(["polo-boxy"]);
    expect((await run("buscar_productos", { talla: "m" })).productos.map((p: Res) => p.producto)).toEqual(["polo-boxy"]);
    expect((await run("buscar_productos", { precio_maximo: 50 })).productos.map((p: Res) => p.producto)).toEqual(["polo-boxy"]);
    expect((await run("buscar_productos", { color: "negro", texto: "cruz" })).productos[0].url).toBe("https://tienda.test/product/baggy-cruz?color=negro");
    expect((await run("buscar_productos", { color: "azul" })).total).toBe(0);
  });

  it("sin coincidencia exacta ordena por palabras; sin nada, dice qué categorías hay", async () => {
    expect((await run("buscar_productos", { texto: "jean baggy rojo" })).productos[0].producto).toBe("baggy-cruz");
    const none = await run("buscar_productos", { texto: "zapatillas" });
    expect(none).toMatchObject({ total: 0, categorias_con_stock: ["PANTALONES", "POLO"] });
  });

  it("con la foto del color buscado o la de portada, en JPEG para WhatsApp", async () => {
    const withPhotos = [
      card({
        slug: "baggy-cruz",
        name: "Baggy Cruz",
        image: { path: "item/baggy-portada.webp", alt: "" },
        colors: [
          { slug: "negro", name: "Negro", hex: null, inStock: true, image: "item/baggy-negro.webp" },
          { slug: "azul", name: "Azul", hex: null, inStock: true, image: null },
        ],
      }),
    ];
    const d = data({ productCards: async () => withPhotos });
    expect((await run("buscar_productos", { texto: "baggy" }, d)).productos[0].foto).toBe("https://tienda.test/api/email-image/item/baggy-portada.webp?w=1080");
    expect((await run("buscar_productos", { texto: "baggy", color: "negro" }, d)).productos[0].foto).toBe("https://tienda.test/api/email-image/item/baggy-negro.webp?w=1080");
    expect((await run("buscar_productos", { texto: "polo" })).productos[0].foto).toBeUndefined();
  });

  it("sin filtros, los destacados primero y nunca los agotados", async () => {
    const res = await run("buscar_productos", {});
    expect(res.productos.map((p: Res) => p.producto)).toEqual(["polo-boxy", "baggy-cruz"]);
  });
});

describe("ver_producto", () => {
  it("cada color con sus tallas y cuánto queda solo si es poco", async () => {
    const res = await run("ver_producto", { producto: "baggy-cruz" });
    expect(res.colores).toEqual([
      {
        color: "Negro",
        tallas: [
          { talla: "30", disponibilidad: "disponible" },
          { talla: "32", disponibilidad: "quedan 2" },
        ],
      },
      { color: "Azul", tallas: [{ talla: "30", disponibilidad: "agotada" }] },
    ]);
    expect(res).toMatchObject({ precio: "S/ 90", guia_de_tallas: "30: cintura 76 cm", promocion: "2 x S/ 100 (2 X 100)" });
  });

  it("hasta dos fotos por color", async () => {
    const images = ["a", "b", "c"].map((n) => ({ path: `item/baggy-${n}.webp`, alt: "" }));
    const withPhotos = { ...baggy, colors: [{ ...baggy.colors[0], images }, baggy.colors[1]] };
    const res = await run("ver_producto", { producto: "baggy-cruz" }, data({ product: async () => withPhotos }));
    expect(res.colores[0].fotos).toEqual([
      "https://tienda.test/api/email-image/item/baggy-a.webp?w=1080",
      "https://tienda.test/api/email-image/item/baggy-b.webp?w=1080",
    ]);
    expect(res.colores[1].fotos).toBeUndefined();
  });

  it("también por el nombre; si no existe, un error para la IA", async () => {
    expect((await run("ver_producto", { producto: "Baggy Cruz" })).producto).toBe("baggy-cruz");
    expect((await run("ver_producto", { producto: "Zapatilla Nube" })).error).toContain("No encontré");
  });
});

describe("opciones_de_envio", () => {
  it("Lima con delivery por su precio, agencias y recojo con la dirección de la tienda", async () => {
    const res = await run("opciones_de_envio", { distrito: "surco" });
    expect(res.distrito).toBe("Santiago De Surco, Lima, Lima");
    const byMethod = Object.fromEntries(res.opciones.map((o: Res) => [o.metodo, o]));
    expect(byMethod["delivery-lima"]).toMatchObject({ precio: "S/ 12", pide: "dirección y referencia" });
    expect(byMethod["recojo-en-tienda"]).toMatchObject({ precio: "gratis", tienda: { direccion: "Jr. Gamarra 123", horario: "Lunes: 09:00–19:00" } });
    expect(byMethod.shalom).toMatchObject({ precio: "el flete se paga al recoger en la agencia", pago_contra_entrega: true, pide: "agencia_id" });
  });

  it("en provincia, sin delivery, con las agencias del distrito", async () => {
    const res = await run("opciones_de_envio", { distrito: "Arequipa" });
    expect(res.opciones.map((o: Res) => o.metodo)).toEqual(["recojo-en-tienda", "shalom"]);
    expect(res.opciones[1].agencias).toEqual([{ agencia_id: "101", nombre: "Arequipa Centro", direccion: "Av. Goyeneche 101", distrito: "Arequipa", horario: "L-S 9-18" }]);
  });

  it("un nombre repetido: el de Lima con delivery, o la lista si se pide otra provincia", async () => {
    expect((await run("opciones_de_envio", { distrito: "San Isidro" })).distrito).toBe("San Isidro, Lima, Lima");
    const d = data({ shipping: async () => ({ methods, limaDistricts: [] }) });
    const res = await run("opciones_de_envio", { distrito: "San Isidro" }, d);
    expect(res.opciones).toEqual(["San Isidro, Lima, Lima", "San Isidro, Huaura, Lima"]);
    expect((await run("opciones_de_envio", { distrito: "Narnia" })).error).toContain("No encontré");
  });
});

describe("crear_pedido", () => {
  const order = (over: Record<string, unknown> = {}) => ({
    prendas: [{ producto: "baggy-cruz", color: "negro", talla: "32", cantidad: 1 }],
    cliente: { nombre: "Ana Pérez", email: "Ana@Example.com", tipo_documento: "dni", numero_documento: "12345678" },
    entrega: { metodo: "delivery-lima", distrito: "Santiago de Surco", direccion: "Av. Primavera 123", referencia: "Puerta azul" },
    pago: "yape_plin",
    ...over,
  });

  it("arma el mismo pedido que el checkout, con el celular del chat, y devuelve el enlace", async () => {
    const placeOrder = vi.fn<BotData["placeOrder"]>(async () => ({ ok: true, orderId: "abc", number: 1024, totalCents: 10200 }));
    const res = await run("crear_pedido", order(), data({ placeOrder }));
    const input = placeOrder.mock.calls[0][0] as CheckoutInput;
    expect(input).toMatchObject({
      name: "Ana Pérez",
      phone: "999111222",
      email: "ana@example.com",
      documentType: "dni",
      documentNumber: "12345678",
      invoiceType: "boleta",
      shippingMethod: "delivery-lima",
      ubigeo: "140130",
      address: "Av. Primavera 123",
      addressReference: "Puerta azul",
      paymentMethod: "yape_plin",
      items: [{ variantId: "00000000-0000-4000-8000-000000000032", quantity: 1 }],
    });
    expect(res).toMatchObject({ numero: 1024, total: "S/ 102", enlace_de_pago: "https://tienda.test/pedido/abc" });
    expect(res.como_pagar).toContain("2 horas");
    expect(res.como_pagar).toContain("El QR está en el enlace");
  });

  it("Yape o Plin: el QR de la tienda para mandárselo al cliente y la captura por el chat", async () => {
    const withQr = { ...settings, payments: { ...settings.payments, walletQr: "pagos/qr-1a2b.webp", walletName: "TWENTY SAC" } } as SiteSettings;
    const res = await run("crear_pedido", order(), data({ settings: async () => withQr }));
    expect(res.yape_plin).toEqual({ qr: "https://tienda.test/api/email-image/pagos/qr-1a2b.webp?w=1080", titular: "TWENTY SAC" });
    expect(res.como_pagar).toContain("S/ 90");
    expect(res.como_pagar).toContain("captura");
    const card = await run("crear_pedido", order({ pago: "tarjeta" }), data({ settings: async () => withQr }));
    expect(card.yape_plin).toBeUndefined();
  });

  it("envío a agencia: manda la agencia elegida", async () => {
    const placeOrder = vi.fn<BotData["placeOrder"]>(async () => ({ ok: true, orderId: "abc", number: 1, totalCents: 9000 }));
    await run("crear_pedido", order({ entrega: { metodo: "shalom", agencia_id: 101 }, pago: "tarjeta" }), data({ placeOrder }));
    expect(placeOrder.mock.calls[0][0]).toMatchObject({ shippingMethod: "shalom", agencyId: "101", paymentMethod: "tarjeta" });
  });

  it("color o talla que no existe, agotada o sin talla: dice las opciones y no crea nada", async () => {
    const placeOrder = vi.fn<BotData["placeOrder"]>();
    const d = data({ placeOrder });
    expect((await run("crear_pedido", order({ prendas: [{ producto: "baggy-cruz", color: "rojo", talla: "30", cantidad: 1 }] }), d)).error).toContain("Opciones: Negro, Azul");
    expect((await run("crear_pedido", order({ prendas: [{ producto: "baggy-cruz", color: "azul", talla: "30", cantidad: 1 }] }), d)).error).toContain("agotada");
    expect((await run("crear_pedido", order({ prendas: [{ producto: "baggy-cruz", color: "negro", cantidad: 1 }] }), d)).error).toContain("Falta el talla");
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("los datos se validan como en el checkout", async () => {
    const res = await run("crear_pedido", order({ cliente: { nombre: "Ana Pérez", email: "no-es-email", tipo_documento: "dni", numero_documento: "123" } }));
    expect(res.error).toMatch(/^(Email|Documento):/);
  });

  it("si la tienda no puede venderlo, el motivo", async () => {
    const res = await run("crear_pedido", order(), data({ placeOrder: async () => ({ ok: false, message: "Alguna prenda se agotó mientras comprabas." }) }));
    expect(res).toEqual({ error: "Alguna prenda se agotó mientras comprabas." });
  });
});

describe("info_tienda y errores", () => {
  it("formas de pago según lo prendido y con llaves", async () => {
    expect((await run("info_tienda", {})).formas_de_pago).toHaveLength(2);
    const res = await run("info_tienda", {}, data({ cardConfigured: false }));
    expect(res.formas_de_pago).toEqual(["Yape o Plin con QR (al crear el pedido se le manda el QR, y la captura se recibe por este chat o en el enlace del pedido)"]);
    expect(res.promociones).toEqual(["2 x S/ 100 (2 X 100)"]);
    expect(res.tienda).toMatchObject({ direccion: "Jr. Gamarra 123" });
  });

  it("captura del pago: si la API no encontró la foto, que la mande otra vez", async () => {
    const submitPaymentProof = vi.fn<BotData["submitPaymentProof"]>();
    const res = await run("registrar_captura_de_pago", { numero: 1024, captura: "foto_12345678" }, data({ submitPaymentProof }));
    expect(res.error).toContain("mande la captura");
    expect((await run("registrar_captura_de_pago", { captura: { mime_type: "image/jpeg", base64: "AA==" } })).error).toContain("numero");
    expect(submitPaymentProof).not.toHaveBeenCalled();
  });

  it("herramienta desconocida o entrada inválida", async () => {
    expect(await run("borrar_todo", {})).toEqual({ error: "La herramienta borrar_todo no existe." });
    expect((await run("ver_producto", {})).error).toContain("producto");
  });

  it("el celular del chat como lo guarda la tienda", () => {
    expect(chatPhone("51999111222")).toBe("999111222");
    expect(chatPhone("15556322838")).toBe("15556322838");
  });
});
