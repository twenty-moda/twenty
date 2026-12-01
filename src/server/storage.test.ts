import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(path.join(tmpdir(), "twenty-media-"));
let saveImage: typeof import("./storage").saveImage;

beforeAll(async () => {
  // Carpeta local, aunque la terminal tenga las llaves de R2.
  for (const key of ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET", "VERCEL"]) vi.stubEnv(key, "");
  vi.stubEnv("MEDIA_LOCAL_DIR", dir);
  ({ saveImage } = await import("./storage"));
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const photo = () => sharp({ create: { width: 900, height: 1200, channels: 3, background: "#333" } }).jpeg().toBuffer();

describe("saveImage", () => {
  it("una foto de producto guarda también su copia de 256 px en mini/", async () => {
    const key = await saveImage(await photo(), "item", "polo-negro-a1b2c3d4");
    expect(key).toBe("item/polo-negro-a1b2c3d4.webp");
    expect(await sharp(readFileSync(path.join(dir, key))).metadata()).toMatchObject({ format: "webp", width: 900 });
    expect(await sharp(readFileSync(path.join(dir, "mini", key))).metadata()).toMatchObject({ format: "webp", width: 256, height: 341 });
  });

  it("las demás fotos no", async () => {
    const key = await saveImage(await photo(), "category", "polos");
    expect(existsSync(path.join(dir, key))).toBe(true);
    expect(existsSync(path.join(dir, "mini", key))).toBe(false);
  });
});
