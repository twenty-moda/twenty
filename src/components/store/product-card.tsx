import Image from "next/image";
import Link from "next/link";
import { ViewTransition, type ReactNode } from "react";
import { cn } from "@/lib/cn";
import type { ProductCard as ProductCardData } from "@/server/services/catalog";
import { Price, promotionLabel } from "./price";

type ProductCardProps = {
  product: ProductCardData;
  /** Las primeras tarjetas visibles cargan su foto de inmediato (LCP). */
  eager?: boolean;
  sizes?: string;
  className?: string;
  /** La foto "vuela" hasta la ficha al abrirla. Solo si el producto aparece una vez en la página (el nombre debe ser único). */
  morph?: boolean;
  /** Color filtrado o buscado (`cardColor`): la tarjeta muestra su foto y la ficha abre en ese color. */
  color?: ProductCardData["colors"][number] | null;
};

/** Nombre compartido entre la foto de la tarjeta y la galería de la ficha. */
export const productMorphName = (slug: string) => `product-${slug}`;

function Morph({ name, enabled, children }: { name: string; enabled: boolean; children: ReactNode }) {
  return enabled ? (
    <ViewTransition name={name} share="morph" default="none">
      {children}
    </ViewTransition>
  ) : (
    children
  );
}

export function ProductCard({
  product,
  eager = false,
  sizes = "(min-width: 1024px) 25vw, (min-width: 768px) 33vw, 50vw",
  className,
  morph = false,
  color = null,
}: ProductCardProps) {
  const colorCount = product.colors.length;
  // Con otro color que el de la portada, su foto y sin la segunda al pasar el mouse (es de la portada).
  const recolored = color?.image && color.image !== product.image?.path ? { path: color.image, alt: `${product.name} ${color.name}` } : null;
  const image = recolored ?? product.image;
  const hoverImage = recolored ? null : product.hoverImage;
  const href = color?.image ? `/product/${product.slug}?color=${encodeURIComponent(color.slug)}` : `/product/${product.slug}`;
  return (
    <article className={cn("group relative", className)}>
      {/* prefetch: trae la ficha completa (es estática, sale del CDN): se abre al instante y la foto puede "volar". */}
      <Link href={href} prefetch className="block transition-transform duration-200 focus-visible:outline-offset-4 active:scale-[0.98]">
        <Morph name={productMorphName(product.slug)} enabled={morph}>
          <div className="relative aspect-3/4 overflow-hidden rounded-lg bg-raised">
            {image ? (
              <Image
                src={image.path}
                alt={image.alt}
                fill
                sizes={sizes}
                loading={eager ? "eager" : "lazy"}
                className={cn(
                  "object-cover transition duration-700 ease-out md:group-hover:scale-[1.04]",
                  hoverImage && "md:group-hover:opacity-0",
                  !product.inStock && "opacity-50",
                )}
              />
            ) : null}
            {hoverImage ? (
              <Image
                src={hoverImage.path}
                alt=""
                fill
                sizes={sizes}
                className="hidden object-cover opacity-0 transition duration-700 ease-out md:block md:group-hover:scale-[1.04] md:group-hover:opacity-100"
              />
            ) : null}

            <div className="absolute top-2 left-2 flex flex-col items-start gap-1">
              {!product.inStock ? (
                <span className="rounded bg-white px-2 py-1 text-[11px] font-bold tracking-wide text-black uppercase">Agotado</span>
              ) : product.promotion ? (
                <span className="rounded bg-white px-2 py-1 text-[11px] font-bold tracking-wide text-black uppercase">
                  {promotionLabel(product.promotion)}
                </span>
              ) : null}
            </div>
          </div>
        </Morph>

        <div className="mt-2.5 space-y-1 px-0.5">
          <h3 className="line-clamp-2 text-sm leading-snug">{product.name}</h3>
          <Price
            priceCents={product.priceCents}
            compareAtPriceCents={product.compareAtPriceCents}
            from={product.hasPriceRange}
            compareLabel={product.outfit ? "Por separado" : undefined}
          />
          {product.outfit ? (
            <p className="text-xs text-subtle">Conjunto · {product.outfit.pieceProductIds.length} piezas</p>
          ) : colorCount > 1 ? (
            <p className="text-xs text-subtle">{colorCount} colores</p>
          ) : null}
        </div>
      </Link>
    </article>
  );
}
