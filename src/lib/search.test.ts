import { describe, expect, it } from "vitest";
import { colorInQuery } from "./search";

const color = (name: string, inStock = true, image: string | null = `item/${name}.webp`) => ({ name, inStock, image });

describe("colorInQuery", () => {
  const jean = [color("Maíz Oscuro"), color("Maíz Claro"), color("Plomo Oscuro", false), color("Plomo Froceado"), color("Hielo", true, null)];

  it("elige el color con más palabras de la búsqueda, sin importar tildes", () => {
    expect(colorInQuery(jean, "baggy maiz claro")?.name).toBe("Maíz Claro");
    expect(colorInQuery(jean, "MAIZ")?.name).toBe("Maíz Oscuro");
  });

  it("a igual coincidencia prefiere uno con stock", () => {
    expect(colorInQuery([color("Plomo Oscuro", false), color("Plomo Froceado")], "plomo")?.name).toBe("Plomo Froceado");
  });

  it("no elige colores sin foto ni por palabras cortas", () => {
    expect(colorInQuery(jean, "hielo")).toBeNull();
    expect(colorInQuery(jean, "ro")).toBeNull();
    expect(colorInQuery(jean, "baggy")).toBeNull();
  });
});
