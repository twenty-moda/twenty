import type { Metadata } from "next";
import { AdminPage } from "@/components/admin/ui";
import { getDb } from "@/server/db/client";
import { listPickerVariants, listWarehouses } from "@/server/services/inventory";
import { requireStaff } from "../../../_lib/auth";
import { SeparateForm } from "./separate-form";

export const instant = false;
export const metadata: Metadata = { title: "Separar prendas" };

export default async function SeparatePage() {
  await requireStaff();
  const db = getDb();
  const [warehouses, variants] = await Promise.all([listWarehouses(db), listPickerVariants(db)]);
  const active = warehouses.filter((w) => w.isActive).map(({ id, name, sellsOnline }) => ({ id, name, sellsOnline }));
  return (
    <AdminPage
      title="Separar prendas"
      back={{ href: "/admin/fallas", label: "Prendas falladas" }}
      description="Escanea o busca cada prenda que se aparta de la venta. Baja el stock y queda en la lista de separadas hasta que vuelva a la venta o se dé de baja."
    >
      {/* El costo no viaja a la pantalla del vendedor. */}
      <SeparateForm warehouses={active} variants={variants.map(({ costCents: _cost, ...v }) => v)} />
    </AdminPage>
  );
}
