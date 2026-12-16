import { connection } from "next/server";
import { BOT_TOOLS } from "@/server/services/whatsapp-bot";
import { checkBotKey } from "../_lib/connector";

/** Las herramientas que el bot de WhatsApp puede usar (nombre, descripción y JSON Schema de la entrada). */
export async function GET(request: Request) {
  await connection();
  const denied = checkBotKey(request);
  if (denied) return denied;
  return Response.json({ tools: BOT_TOOLS });
}
