import { describe, expect, it } from "vitest";
import { shipmentsApi } from "./courier-shipments";

type Call = { url: string; method: string; key: string | null; body: unknown };

/** API falsa: responde `reply(url, método)` y guarda cada llamada. */
function fakeApi(reply: (url: string, method: string) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({ url: String(url), method: init?.method ?? "GET", key: headers.get("x-api-key"), body: init?.body ? JSON.parse(String(init.body)) : null });
    return reply(String(url), init?.method ?? "GET");
  }) as typeof fetch;
  return { api: shipmentsApi("https://api.example/v1/", { shalom: "sk_shalom", olva: "sk_olva" }, fetchImpl), calls };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const shalomBody = {
  origin: "5",
  destination: "220",
  package: "xs" as const,
  quantity: 1 as const,
  payer: "recipient" as const,
  recipient: { document: "45678912", name: "ANA", paternalSurname: "DIAZ", maternalSurname: "RUIZ", phone: "987654321" },
  declaration: "clothes" as const,
};

describe("shipmentsApi", () => {
  it("crea la guía de Shalom con la llave de Shalom y la de Olva con la de Olva", async () => {
    const { api, calls } = fakeApi((url) => json(201, url.includes("shalom") ? { orderNumber: "106230590", orderCode: "W7KW", securityCode: "4821", oseId: "998877" } : { cartId: "abc-123" }));
    expect(await api.createShalom(shalomBody)).toEqual({ ok: true, data: { orderNumber: "106230590", orderCode: "W7KW", securityCode: "4821", oseId: "998877" } });
    expect(calls[0]).toMatchObject({ url: "https://api.example/v1/shalom/shipments", method: "POST", key: "sk_shalom", body: shalomBody });
    await api.createOlva({} as never);
    expect(calls[1]).toMatchObject({ url: "https://api.example/v1/olva/shipments", key: "sk_olva" });
  });

  it("un rechazo de la API (datos, cuenta, cupo) es definitivo: no se creó nada", async () => {
    for (const status of [400, 403, 404, 409, 429]) {
      const { api } = fakeApi(() => json(status, { success: false, message: "recipient.phone: debe ser un celular de 9 dígitos" }));
      expect(await api.createShalom(shalomBody)).toEqual({ ok: false, definite: true, status, message: "recipient.phone: debe ser un celular de 9 dígitos" });
    }
  });

  it("un 5xx, un corte o una respuesta rara dejan la duda (pudo crearse en el courier)", async () => {
    expect(await fakeApi(() => json(502, { message: "Shalom Pro registró el envío pero no devolvió la guía" })).api.createShalom(shalomBody)).toMatchObject({
      ok: false,
      definite: false,
      status: 502,
    });
    expect(await fakeApi(() => new Response("<html>", { status: 504 })).api.createShalom(shalomBody)).toMatchObject({ ok: false, definite: false, message: "La API respondió 504." });
    const down = fakeApi(() => {
      throw new TypeError("fetch failed");
    });
    expect(await down.api.createShalom(shalomBody)).toEqual({ ok: false, definite: false, status: 0, message: "No se pudo hablar con la API." });
    const slow = fakeApi(() => {
      throw new DOMException("timeout", "TimeoutError");
    });
    expect(await slow.api.createOlva({} as never)).toMatchObject({ ok: false, definite: false, message: "La API no respondió a tiempo." });
  });

  it("cuenta de Shalom Pro: conectada, sin conectar (404) y conectar", async () => {
    const view = { account: "default", email: "ventas@example.com", sender: { name: "ANA", paternalSurname: "DIAZ", maternalSurname: "RUIZ", document: "45678912", documentType: "DNI", phone: "987654321" } };
    expect(await fakeApi(() => json(200, view)).api.shalomAccount()).toEqual({ email: "ventas@example.com", sender: view.sender });
    expect(await fakeApi(() => json(404, { message: "Primero conecta tu cuenta" })).api.shalomAccount()).toBeNull();

    const connect = fakeApi(() => json(200, view));
    expect(await connect.api.connectShalom("ventas@example.com", "secreta")).toMatchObject({ ok: true, data: { email: "ventas@example.com" } });
    expect(connect.calls[0]).toMatchObject({ url: "https://api.example/v1/shalom/pro/account", method: "PUT", body: { email: "ventas@example.com", password: "secreta" } });
    expect(await fakeApi(() => json(502, { message: "Correo o contraseña incorrectos" })).api.connectShalom("x@example.com", "mal")).toMatchObject({
      ok: false,
      message: "Correo o contraseña incorrectos",
    });
  });

  it("orígenes de Shalom: solo las agencias de Lima y Callao que despachan", async () => {
    const agency = (code: string, department: string, district: string, sendsShipments: boolean) => ({ code, name: `AG ${code}`, address: "Jr. X 1", department, province: department, district, sendsShipments });
    const { api } = fakeApi(() => json(200, [agency("43", "LIMA", "LA VICTORIA", true), agency("5", "LIMA", "LA VICTORIA", true), agency("7", "AREQUIPA", "AREQUIPA", true), agency("735", "LIMA", "LA VICTORIA", false), agency("9", "CALLAO", "BELLAVISTA", true)]));
    expect((await api.shalomOrigins()).map((o) => o.code)).toEqual(["9", "43", "5"]);
  });

  it("el rótulo y el ticket se piden por el id del courier", async () => {
    const { api, calls } = fakeApi(() => new Response(new Uint8Array([37, 80, 68, 70]), { status: 200, headers: { "content-type": "application/pdf" } }));
    await api.document("shalom", "998877", "label");
    await api.document("shalom", "998877", "ticket");
    await api.document("olva", "abc-123", "label");
    expect(calls.map((c) => [c.url, c.key])).toEqual([
      ["https://api.example/v1/shalom/shipments/998877/label", "sk_shalom"],
      ["https://api.example/v1/shalom/shipments/998877/ticket", "sk_shalom"],
      ["https://api.example/v1/olva/shipments/abc-123/label", "sk_olva"],
    ]);
  });
});
