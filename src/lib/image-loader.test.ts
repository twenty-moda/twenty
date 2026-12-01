import { afterEach, describe, expect, it, vi } from "vitest";

/** El loader lee las variables al cargarse: cada caso lo vuelve a importar con las suyas. */
async function loaderWith(env: Record<string, string>) {
  vi.resetModules();
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  return (await import("./image-loader")).default;
}

afterEach(() => vi.unstubAllEnvs());

describe("image loader", () => {
  const BUCKET = "https://pub-test.r2.dev";

  it("las miniaturas de producto usan la foto chica del bucket", async () => {
    const load = await loaderWith({ NEXT_PUBLIC_MEDIA_URL: BUCKET, NEXT_PUBLIC_MEDIA_TRANSFORM: "" });
    expect(load({ src: "item/TMW-0001.webp", width: 128 })).toBe(`${BUCKET}/mini/item/TMW-0001.webp`);
    expect(load({ src: "item/TMW-0001.webp", width: 256 })).toBe(`${BUCKET}/mini/item/TMW-0001.webp`);
    expect(load({ src: "item/TMW-0001.webp", width: 384 })).toBe(`${BUCKET}/item/TMW-0001.webp`);
  });

  it("las demás fotos y /public van siempre en original", async () => {
    const load = await loaderWith({ NEXT_PUBLIC_MEDIA_URL: BUCKET, NEXT_PUBLIC_MEDIA_TRANSFORM: "" });
    expect(load({ src: "category/polos.webp", width: 128 })).toBe(`${BUCKET}/category/polos.webp`);
    expect(load({ src: "/brand/twenty-logo.webp", width: 128 })).toBe("/brand/twenty-logo.webp");
  });

  it("en desarrollo (carpeta local) no hay fotos chicas", async () => {
    const load = await loaderWith({ NEXT_PUBLIC_MEDIA_URL: "/media", NEXT_PUBLIC_MEDIA_TRANSFORM: "" });
    expect(load({ src: "item/TMW-0001.webp", width: 128 })).toBe("/media/item/TMW-0001.webp");
  });

  it("con el CDN de Cloudflare redimensiona en vez de usar la foto chica", async () => {
    const load = await loaderWith({ NEXT_PUBLIC_MEDIA_URL: "https://media.twentymoda.com", NEXT_PUBLIC_MEDIA_TRANSFORM: "cloudflare" });
    expect(load({ src: "item/TMW-0001.webp", width: 128 })).toBe("https://media.twentymoda.com/cdn-cgi/image/width=128,quality=75,format=auto/item/TMW-0001.webp");
  });
});
