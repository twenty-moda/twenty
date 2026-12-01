import type { ProductCard } from "@/server/services/catalog";
import { matchesAllWords, normalizeText } from "./slug";

/** Índice liviano para la búsqueda instantánea del header (se descarga al abrir el buscador). */
export type SearchEntry = {
  slug: string;
  name: string;
  category: string;
  fit: string | null;
  colors: string[];
  /** Colores con foto: si se busca uno ("polo blanco"), el resultado muestra su foto y abre la ficha en ese color. */
  colorPhotos: { slug: string; name: string; image: string; inStock: boolean }[];
  image: string | null;
  priceCents: number;
  compareAtPriceCents: number | null;
  inStock: boolean;
};

export function toSearchEntry(card: ProductCard): SearchEntry {
  return {
    slug: card.slug,
    name: card.name,
    category: card.category.name,
    fit: card.fit?.name ?? null,
    colors: card.colors.map((c) => c.name),
    colorPhotos: card.colors.flatMap((c) => (c.image ? [{ slug: c.slug, name: c.name, image: c.image, inStock: c.inStock }] : [])),
    image: card.image?.path ?? null,
    priceCents: card.priceCents,
    compareAtPriceCents: card.compareAtPriceCents,
    inStock: card.inStock,
  };
}

export function searchEntries(entries: SearchEntry[], query: string): SearchEntry[] {
  if (!query.trim()) return [];
  return entries.filter((e) => matchesAllWords([e.name, e.category, e.fit ?? "", ...e.colors].join(" "), query));
}

/**
 * El color (con foto) que nombra la búsqueda: el que tiene más palabras de ella ("polo blanco" → Blanco, "maiz claro"
 * → Maíz Claro antes que Maíz Oscuro); a igual coincidencia, el primero con stock. Solo cuentan las palabras de 3 letras
 * o más, para que "ro" no elija un color. Null si la búsqueda no nombra ninguno.
 */
export function colorInQuery<C extends { name: string; image: string | null; inStock: boolean }>(colors: C[], query: string): C | null {
  const words = normalizeText(query)
    .split(/\s+/)
    .filter((word) => word.length >= 3);
  let best: C | null = null;
  let bestScore = 0;
  for (const color of colors) {
    if (!color.image) continue;
    const name = normalizeText(color.name);
    const score = words.filter((word) => name.includes(word)).length;
    if (score > bestScore || (score > 0 && score === bestScore && !best?.inStock && color.inStock)) {
      best = color;
      bestScore = score;
    }
  }
  return best;
}
