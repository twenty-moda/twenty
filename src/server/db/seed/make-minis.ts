/**
 * Crea en R2 la copia chica ("mini/item/…", 256 px) de cada foto de producto que no la tenga (`src/lib/image-mini.ts`).
 * Las fotos que se suben desde el panel ya la traen; esto es para las de antes. Salta las que ya están: se puede repetir.
 * Lista el bucket entero, así cubre también las fotos que solo usa la BD de preview.
 *
 * Uso: R2_ACCOUNT_ID=… R2_ACCESS_KEY_ID=… R2_SECRET_ACCESS_KEY=… R2_BUCKET=… pnpm media:minis
 */
import { hasMini, miniKey } from "@/lib/image-mini";
import { getMedia, listMediaKeys, makeMini, putMedia } from "../../storage";

async function main() {
  const keys = await listMediaKeys();
  const photos = [...keys].filter(hasMini);
  const pending = photos.filter((key) => !keys.has(miniKey(key)));
  console.log(`${photos.length} fotos de producto · ${photos.length - pending.length} ya tienen la copia chica · ${pending.length} por crear`);

  let done = 0;
  const failed: string[] = [];
  const queue = [...pending];
  const worker = async () => {
    for (let key = queue.shift(); key; key = queue.shift()) {
      try {
        const image = await getMedia(key);
        if (!image) throw new Error("no está en R2");
        await putMedia(miniKey(key), await makeMini(image), "image/webp");
      } catch (error) {
        failed.push(key);
        console.warn(`  ⚠️  ${key}: ${error instanceof Error ? error.message : error}`);
      }
      if (++done % 50 === 0 || done === pending.length) console.log(`  ${done}/${pending.length}`);
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  if (failed.length) {
    console.error(`${failed.length} sin copia chica: revisarlas y volver a correr.`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
