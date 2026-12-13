import { CheckCircle2, ExternalLink } from "lucide-react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AdminPage, Badge, buttonClass, Card } from "@/components/admin/ui";
import { outfitPieceProblem, PRODUCT_STATUS_LABEL } from "@/lib/product-status";
import { getDb } from "@/server/db/client";
import { getAdminProduct, getCatalogOptions, getDeleteImpact, listOutfitCandidates, type DeleteImpact } from "@/server/services/admin-products";
import { requireAdmin } from "../../../_lib/auth";
import { DeleteProductButton } from "../delete-product-button";
import { OutfitEditor } from "../outfit-editor";
import { PhotoManager } from "../photo-manager";
import { ProductForm } from "../product-form";
import { VariantsEditor } from "../variants-editor";

export const instant = false;
export const metadata: Metadata = { title: "Editar producto" };

const UUID = /^[0-9a-f-]{36}$/i;

export default async function EditProductPage({ params, searchParams }: PageProps<"/admin/productos/[id]">) {
  await requireAdmin();
  const { id } = await params;
  const isNew = (await searchParams).nuevo === "1";
  if (!UUID.test(id)) notFound();
  const db = getDb();
  const [data, options, impact] = await Promise.all([getAdminProduct(db, id), getCatalogOptions(db), getDeleteImpact(db, id)]);
  if (!data) notFound();
  const { product, variants, images, pieces } = data;
  const outfit = product.kind === "outfit";
  const candidates = outfit ? (await listOutfitCandidates(db)).filter((c) => c.id !== product.id) : [];

  const variantColors = [...new Map(variants.map((v) => [v.colorId, { id: v.colorId, name: v.colorName }])).values()];
  const activeVariants = variants.filter((v) => v.isActive).length;
  const missing = (
    outfit
      ? [pieces.length < 2 && "prendas", !product.outfitPriceCents && "precio", images.length === 0 && "fotos"]
      : product.status === "pos_only"
        ? // Solo para el punto de venta: no necesita fotos y vende también las variantes apagadas.
          [variants.length === 0 && "variantes"]
        : [activeVariants === 0 && "variantes activas", images.length === 0 && "fotos"]
  ).filter(Boolean);
  const piecesProblem = pieces.find((p) => outfitPieceProblem(p.status) || p.totalStock === 0);
  const piecesProblemText = piecesProblem ? outfitPieceProblem(piecesProblem.status) : null;

  return (
    <AdminPage
      back={{ href: "/admin/productos", label: "Productos" }}
      title={product.name}
      description={
        <span className="flex flex-wrap items-center gap-2">
          <Badge tone={product.status === "active" ? "success" : product.status === "pos_only" ? "info" : "neutral"}>{PRODUCT_STATUS_LABEL[product.status]}</Badge>
          {product.status === "pos_only" ? <span className="text-muted">Se vende en el punto de venta; no aparece en la web.</span> : null}
          {outfit ? <Badge>Conjunto</Badge> : null}
          {missing.length ? <span className="text-warning">Falta: {missing.join(", ").replace(/, ([^,]*)$/, " y $1")}</span> : null}
          {!missing.length && piecesProblem ? (
            <span className="text-warning">
              {piecesProblemText ? `“${piecesProblem.name}” ${piecesProblemText}: el conjunto no se vende.` : `“${piecesProblem.name}” no tiene stock: el conjunto sale agotado.`}
            </span>
          ) : null}
        </span>
      }
      actions={
        product.status === "active" ? (
          <a href={`/product/${product.slug}`} target="_blank" rel="noopener noreferrer" className={buttonClass("secondary")}>
            <ExternalLink className="size-4" aria-hidden /> Ver en la tienda
          </a>
        ) : null
      }
    >
      {isNew ? (
        <p className="mb-4 flex items-center gap-2 rounded-xl bg-success/15 px-4 py-3 text-sm text-success">
          <CheckCircle2 className="size-4" aria-hidden />{" "}
          {outfit ? "Conjunto creado. Ahora elige sus prendas y el precio, y sube sus fotos." : "Producto creado. Ahora agrega sus variantes (color y talla) y sus fotos."}
        </p>
      ) : null}

      <nav aria-label="Secciones" className="no-scrollbar sticky top-14 z-20 -mx-4 mb-4 flex gap-2 overflow-x-auto border-b border-line bg-ink/90 px-4 py-2 backdrop-blur-md lg:top-0">
        {[
          ["#datos", "Datos"],
          outfit ? ["#prendas", `Prendas y precio (${pieces.length})`] : ["#variantes", `Variantes (${variants.length})`],
          ["#fotos", `Fotos (${images.length})`],
        ].map(([href, label]) => (
          <a key={href} href={href} className="inline-flex h-9 shrink-0 items-center rounded-full border border-line px-4 text-sm">
            {label}
          </a>
        ))}
      </nav>

      <div className="space-y-4">
        <div id="datos" className="scroll-mt-32">
          <Card title={outfit ? "Datos del conjunto" : "Datos del producto"}>
            <ProductForm
              productId={product.id}
              kind={product.kind}
              categories={options.categories}
              fits={options.fits}
              initial={{
                name: product.name,
                slug: product.slug,
                categoryId: product.categoryId,
                fitId: product.fitId,
                description: product.description,
                sizeGuide: product.sizeGuide,
                status: product.status,
                isFeatured: product.isFeatured,
                metaTitle: product.metaTitle,
                metaDescription: product.metaDescription,
              }}
            />
          </Card>
        </div>

        {outfit ? (
          <div id="prendas" className="scroll-mt-32">
            <Card title="Prendas y precio del conjunto">
              <OutfitEditor
                productId={product.id}
                candidates={candidates}
                initial={{ priceCents: product.outfitPriceCents, pieces: pieces.map((p) => ({ productId: p.productId, label: p.label ?? "" })) }}
              />
            </Card>
          </div>
        ) : (
          <div id="variantes" className="scroll-mt-32">
            <Card title="Variantes: color, talla, precio, costo y stock">
              <VariantsEditor
                productId={product.id}
                colors={options.colors.map((c) => ({ value: c.name, hex: c.hex }))}
                sizeLabels={options.sizes.map((s) => s.label)}
                initial={variants.map((v) => ({
                  id: v.id,
                  color: v.colorName,
                  size: v.sizeLabel,
                  sku: v.sku,
                  priceCents: v.priceCents,
                  compareAtPriceCents: v.compareAtPriceCents,
                  costCents: v.costCents,
                  stock: v.stock,
                  isActive: v.isActive,
                }))}
              />
            </Card>
          </div>
        )}

        <div id="fotos" className="scroll-mt-32">
          <Card title="Fotos">
            {outfit ? (
              <PhotoManager productId={product.id} colors={[]} outfit photos={images.map((i) => ({ id: i.id, path: i.path, colorId: i.colorId }))} />
            ) : variantColors.length === 0 && images.length === 0 ? (
              <p className="text-sm text-muted">Primero guarda al menos una variante: las fotos se ordenan por color.</p>
            ) : (
              <PhotoManager productId={product.id} colors={variantColors} photos={images.map((i) => ({ id: i.id, path: i.path, colorId: i.colorId }))} />
            )}
          </Card>
        </div>

        <Card title="Eliminar">
          <DeleteImpactText impact={impact} archived={product.status === "archived"} />
          <DeleteProductButton productId={product.id} disabled={impact.outfits.length > 0} />
        </Card>
      </div>
    </AdminPage>
  );
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Qué se conserva y qué se pierde al eliminar: los pedidos guardan su copia de la prenda; el stock y el kardex se van. */
function DeleteImpactText({ impact, archived }: { impact: DeleteImpact; archived: boolean }) {
  if (impact.outfits.length) {
    const names = impact.outfits.map((n) => `“${n}”`).join(", ");
    return <p className="mb-3 text-sm text-warning">Es pieza de {impact.outfits.length === 1 ? "el conjunto" : "los conjuntos"} {names}: quítala del conjunto antes de eliminarla.</p>;
  }
  const sold = [impact.webOrders && count(impact.webOrders, "pedido de la web", "pedidos de la web"), impact.storeSales && count(impact.storeSales, "venta en tienda", "ventas en tienda")].filter(Boolean);
  const lost = ["sus fotos", impact.stockUnits > 0 && `las ${count(impact.stockUnits, "unidad", "unidades")} en stock`, "sus movimientos del kardex"].filter(Boolean) as string[];
  return (
    <div className="mb-3 space-y-2 text-sm text-muted">
      <p>
        Se borra del panel, de la web y del punto de venta.
        {archived ? null : " Si solo quieres que deje de venderse por ahora, cambia el estado a «Archivado»."}
      </p>
      {sold.length ? <p>Ya se vendió ({sold.join(" y ")}): esos pedidos y comprobantes no cambian, guardan el nombre, la talla, el color y el precio.</p> : null}
      <p>Se pierden {lost.join(", ").replace(/, ([^,]*)$/, " y $1")}.</p>
      {impact.openWebOrders ? (
        <p className="text-warning">
          {count(impact.openWebOrders, "pedido sin entregar la lleva", "pedidos sin entregar la llevan")}: se despachan igual, pero si se anulan la prenda no vuelve al stock.
        </p>
      ) : null}
    </div>
  );
}
