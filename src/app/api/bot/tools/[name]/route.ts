import { z } from "zod";
import { runBotTool } from "@/server/services/whatsapp-bot";
import { botData, checkBotKey } from "../../_lib/connector";

const bodySchema = z.object({
  input: z.unknown().optional(),
  context: z.object({
    /** El WhatsApp del cliente (código de país + número, sin +). */
    waId: z.string().regex(/^\d{6,15}$/),
    name: z.string().max(120).nullable().optional(),
  }),
});

/** Corre una herramienta para el bot. Lo que la IA tiene que explicar al cliente vuelve como `{ error }` con 200. */
export async function POST(request: Request, { params }: RouteContext<"/api/bot/tools/[name]">) {
  const denied = checkBotKey(request);
  if (denied) return denied;
  const { name } = await params;
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Cuerpo inválido: { input, context: { waId } }" }, { status: 400 });
  const { input, context } = parsed.data;
  try {
    return Response.json(await runBotTool(botData(), name, input, { waId: context.waId, name: context.name ?? null }));
  } catch (error) {
    console.error(`[bot] ${name}:`, error instanceof Error ? error.message : error);
    return Response.json({ error: "El sistema de la tienda tuvo un problema. Intenta otra vez o pasa el chat a una persona." }, { status: 500 });
  }
}
