"use client";

import {
  ArrowLeftRight,
  Banknote,
  Barcode,
  BookOpenText,
  Boxes,
  ChartColumn,
  ChartNoAxesCombined,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  FolderTree,
  Inbox,
  LayoutDashboard,
  LayoutTemplate,
  LogOut,
  Menu,
  Newspaper,
  PackageX,
  ReceiptText,
  ScanBarcode,
  Shirt,
  ShoppingBag,
  Tag,
  TicketPercent,
  Truck,
  UserCog,
  Users,
  Wallet,
  Warehouse,
} from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, type ReactNode } from "react";
import { cn } from "@/lib/cn";
import { canAccess, panelHome, type PanelAccess, type PanelRole } from "@/lib/panel-access";
import { InstallAppButton, InstallAppNotice } from "./install-app";
import { Logo } from "../store/logo";
import { Sheet } from "../ui/sheet";

type Badge = "orders" | "messages" | "complaints" | "sunat";
/** `access`: quién ve el enlace (por defecto, solo el admin; ver src/lib/panel-access.ts). */
type NavItem = { href: string; label: string; icon: typeof LayoutDashboard; badge?: Badge; access?: PanelAccess };

/**
 * Cada perfil ve los enlaces que le tocan; un grupo sin enlaces no aparece. El punto de venta no va en la lista: es el
 * botón «Vender» de arriba, y en él no se ve el menú (modo caja).
 */
const NAV_GROUPS: { title?: string; items: NavItem[] }[] = [
  {
    items: [
      { href: "/admin", label: "Resumen", icon: LayoutDashboard },
      { href: "/admin/reportes", label: "Reportes", icon: ChartNoAxesCombined },
    ],
  },
  {
    title: "Tienda",
    items: [
      { href: "/admin/caja", label: "Caja", icon: Banknote, access: "staff" },
      { href: "/admin/ventas-tienda", label: "Comprobantes", icon: ReceiptText, badge: "sunat", access: "staff" },
      { href: "/admin/gastos", label: "Gastos", icon: Wallet, access: "staff" },
      { href: "/admin/cotizaciones", label: "Cotizaciones", icon: FileText, access: "staff" },
    ],
  },
  {
    title: "Inventario",
    items: [
      { href: "/admin/stock", label: "Stock por talla", icon: Boxes },
      { href: "/admin/movimientos", label: "Ingresos y traslados", icon: ArrowLeftRight },
      { href: "/admin/fallas", label: "Prendas falladas", icon: PackageX, access: "staff" },
      { href: "/admin/etiquetas", label: "Etiquetas", icon: Barcode },
      { href: "/admin/almacenes", label: "Almacenes", icon: Warehouse },
    ],
  },
  {
    title: "Web",
    items: [
      { href: "/admin/pedidos", label: "Pedidos", icon: ShoppingBag, badge: "orders", access: "orders" },
      { href: "/admin/clientes", label: "Clientes", icon: Users },
      { href: "/admin/mensajes", label: "Mensajes", icon: Inbox, badge: "messages" },
      { href: "/admin/reclamos", label: "Libro de Reclamaciones", icon: BookOpenText, badge: "complaints" },
    ],
  },
  {
    title: "Catálogo",
    items: [
      { href: "/admin/productos", label: "Productos", icon: Shirt },
      { href: "/admin/inventario", label: "Precios y stock web", icon: Tag },
      { href: "/admin/importar", label: "Carga masiva", icon: FileSpreadsheet },
      { href: "/admin/promociones", label: "Promociones", icon: Tag },
      { href: "/admin/cupones", label: "Cupones", icon: TicketPercent },
      { href: "/admin/categorias", label: "Categorías", icon: FolderTree },
    ],
  },
  {
    title: "Contenido",
    items: [
      { href: "/admin/visitas", label: "Visitas", icon: ChartColumn },
      { href: "/admin/blog", label: "Blog", icon: Newspaper },
      { href: "/admin/contenido", label: "Contenido de la web", icon: LayoutTemplate },
      { href: "/admin/envios", label: "Envíos", icon: Truck },
    ],
  },
  {
    title: "Ajustes",
    items: [{ href: "/admin/equipo", label: "Equipo", icon: UserCog }],
  },
];
const NAV = NAV_GROUPS.flatMap((g) => g.items);
const groupsFor = (role: PanelRole) =>
  NAV_GROUPS.map((g) => ({ ...g, items: g.items.filter((i) => canAccess(role, i.access ?? "admin")) })).filter((g) => g.items.length > 0);

type AdminShellProps = {
  /** `login`: el correo o «usuario …» (las cuentas del equipo sin correo). */
  user: { name: string; login: string };
  role: PanelRole;
  openOrders: number;
  /** Pendientes por sección (se muestran como número en el menú). */
  badges: Record<Badge, number>;
  logout: () => Promise<void>;
  children: ReactNode;
};

export function AdminShell({ user, role, openOrders, badges, logout, children }: AdminShellProps) {
  const pathname = usePathname();
  const [menuOpen, setMenuOpen] = useState(false);
  const current = NAV.find((n) => (n.href === "/admin" ? pathname === "/admin" : pathname.startsWith(n.href)));
  // Modo caja: el punto de venta ocupa toda la pantalla y trae su propia barra (tienda, caja, salir).
  // El aviso de la app va a la izquierda: a la derecha está el botón de cobrar.
  if (pathname === "/admin/pos")
    return (
      <>
        <main className="min-h-dvh min-w-0">{children}</main>
        <InstallAppNotice side="left" />
      </>
    );

  const nav = (onNavigate?: () => void) => (
    <nav aria-label="Panel" className="flex flex-1 flex-col">
      <div className="space-y-4 px-3">
        <Link href="/admin/pos" onClick={onNavigate} className="flex h-12 items-center justify-center gap-2 rounded-full bg-white font-extrabold text-black transition hover:bg-white/85">
          <ScanBarcode className="size-5" aria-hidden /> Vender
        </Link>
        {groupsFor(role).map((group, gi) => (
          <div key={group.title ?? gi}>
            {group.title ? <p className="mb-1 px-3 text-[11px] font-semibold tracking-widest text-subtle uppercase">{group.title}</p> : null}
            <ul className="space-y-1">
              {group.items.map((item) => {
                const active = item === current;
                const Icon = item.icon;
                const count = item.badge ? badges[item.badge] : 0;
                return (
                  <li key={item.href}>
                    <Link
                      href={item.href}
                      onClick={onNavigate}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "flex h-11 items-center gap-3 rounded-xl px-3 text-sm transition",
                        active ? "bg-white font-semibold text-black" : "text-muted hover:bg-raised hover:text-white",
                      )}
                    >
                      <Icon className="size-[18px] shrink-0" aria-hidden />
                      <span className="flex-1">{item.label}</span>
                      {count > 0 ? (
                        <span
                          className={cn(
                            "rounded-full px-2 py-0.5 text-xs font-bold tabular-nums",
                            active ? "bg-black text-white" : item.badge === "complaints" ? "bg-danger text-white" : "bg-warning text-black",
                          )}
                        >
                          {count}
                        </span>
                      ) : null}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
      <div className="mt-auto space-y-1 border-t border-line px-3 pt-3 pb-4">
        <InstallAppButton />
        <a href="/" target="_blank" rel="noopener noreferrer" className="flex h-11 items-center gap-3 rounded-xl px-3 text-sm text-muted hover:bg-raised hover:text-white">
          <ExternalLink className="size-[18px]" aria-hidden /> Ver la tienda
        </a>
        <form action={logout}>
          <button type="submit" className="flex h-11 w-full items-center gap-3 rounded-xl px-3 text-left text-sm text-muted hover:bg-raised hover:text-white">
            <LogOut className="size-[18px]" aria-hidden />
            <span className="min-w-0 flex-1">
              Salir <span className="block truncate text-xs text-subtle">{user.login}</span>
            </span>
          </button>
        </form>
      </div>
    </nav>
  );

  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[256px_minmax(0,1fr)]">
      <aside className="sticky top-0 hidden h-dvh flex-col overflow-y-auto border-r border-line bg-surface pt-5 lg:flex">
        <Link href={panelHome(role)} className="mb-6 px-6">
          <Logo className="w-28" />
        </Link>
        {nav()}
      </aside>

      <header className="sticky top-0 z-40 flex h-14 items-center gap-2 border-b border-line bg-ink/90 px-1 backdrop-blur-md lg:hidden">
        <button type="button" onClick={() => setMenuOpen(true)} aria-label="Abrir menú" className="grid size-12 place-items-center">
          <Menu className="size-6" aria-hidden />
        </button>
        <span className="flex-1 truncate text-sm font-semibold">{current?.label ?? "Admin"}</span>
        {openOrders > 0 ? (
          <Link href="/admin/pedidos?estado=abiertos" className="mr-2 inline-flex h-9 shrink-0 items-center rounded-full bg-warning px-3 text-xs font-bold text-black">
            {openOrders} por atender
          </Link>
        ) : null}
      </header>
      <Sheet open={menuOpen} onClose={() => setMenuOpen(false)} side="left" title="TWENTY Admin">
        <div className="flex min-h-full flex-col pt-3">{nav(() => setMenuOpen(false))}</div>
      </Sheet>

      <main className="min-w-0">{children}</main>
      <InstallAppNotice />
    </div>
  );
}
