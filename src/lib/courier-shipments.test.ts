import { describe, expect, it } from "vitest";
import { courierMobile, splitFullName, suggestedDeclaredSoles, suggestedShalomPackage, suggestedWeightKg } from "./courier-shipments";

describe("splitFullName", () => {
  it("los dos últimos son los apellidos", () => {
    expect(splitFullName("María Fernanda Pérez Gómez")).toEqual({ names: "María Fernanda", paternal: "Pérez", maternal: "Gómez" });
    expect(splitFullName("  Ana   Díaz  Ruiz ")).toEqual({ names: "Ana", paternal: "Díaz", maternal: "Ruiz" });
  });

  it("apellidos compuestos con sus partículas", () => {
    expect(splitFullName("Juan de la Cruz Pérez")).toEqual({ names: "Juan", paternal: "de la Cruz", maternal: "Pérez" });
    expect(splitFullName("Rosa Elena Del Castillo San Martín")).toEqual({ names: "Rosa Elena", paternal: "Del Castillo", maternal: "San Martín" });
  });

  it("con dos palabras o una, lo que se pueda (el equipo completa)", () => {
    expect(splitFullName("Ana Díaz")).toEqual({ names: "Ana", paternal: "Díaz", maternal: "" });
    expect(splitFullName("Ana")).toEqual({ names: "Ana", paternal: "", maternal: "" });
    expect(splitFullName("")).toEqual({ names: "", paternal: "", maternal: "" });
  });
});

describe("courierMobile", () => {
  it("deja solo los 9 dígitos del celular", () => {
    expect(courierMobile("987 654 321")).toBe("987654321");
    expect(courierMobile("+51 987-654-321")).toBe("987654321");
    expect(courierMobile("51987654321")).toBe("987654321");
  });

  it("un fijo o un número incompleto no sirve", () => {
    expect(courierMobile("014251234")).toBeNull();
    expect(courierMobile("98765432")).toBeNull();
    expect(courierMobile("")).toBeNull();
  });
});

describe("propuestas del formulario", () => {
  it("peso de medio kilo por prenda, mínimo medio kilo", () => {
    expect(suggestedWeightKg(0)).toBe(0.5);
    expect(suggestedWeightKg(1)).toBe(0.5);
    expect(suggestedWeightKg(3)).toBe(1.5);
  });

  it("caja de Shalom según las prendas", () => {
    expect([1, 2, 3, 4, 6, 7].map(suggestedShalomPackage)).toEqual(["xs", "s", "s", "m", "m", "l"]);
  });

  it("valor declarado de Olva: lo pagado por las prendas, hasta S/ 500", () => {
    expect(suggestedDeclaredSoles(15_990)).toBe(160);
    expect(suggestedDeclaredSoles(80_000)).toBe(500);
    expect(suggestedDeclaredSoles(-100)).toBe(0);
  });
});
