#!/usr/bin/env node
/**
 * Replays a Meta-shaped WhatsApp delivery against the local Worker, signed with
 * what the app secret from .dev.vars. Exercises the whole flow without Meta.
 *
 * Usage:
 *   node scripts/replay-webhook.ts --to 573001112233
 *   node scripts/replay-webhook.ts --to 573001112233 --text "hola tienes cita mañana en la tarde"
 *   node scripts/replay-webhook.ts --to 573001112233 --button "confirm:2027-01-06T15:00"
 *   node scripts/replay-webhook.ts --to 573001112233 --url https://<worker>.workers.dev/webhook
 */
import { createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { parseEnvFile } from "./check-env.ts";

export interface ReplayOptions {
  /** Customer number that appears as the sender (and receives the replies). */
  from: string;
  text?: string;
  buttonId?: string;
  buttonTitle?: string;
  url: string;
  messageId?: string;
  now?: number;
}

function messageBody(options: ReplayOptions): { body: Record<string, unknown>; messageId: string } {
  const messageId = options.messageId ?? `wamid.replay.${options.now ?? Date.now()}`;
  const timestamp = String(Math.floor((options.now ?? Date.now()) / 1000));
  const base = { from: options.from, id: messageId, timestamp };
  if (options.buttonId) {
    return {
      messageId,
      body: {
        ...base,
        type: "interactive",
        interactive: {
          type: "button_reply",
          button_reply: { id: options.buttonId, title: options.buttonTitle ?? "botón" },
        },
      },
    };
  }
  return {
    messageId,
    body: {
      ...base,
      type: "text",
      text: { body: options.text ?? "hola tienes cita para mañana en la tarde" },
    },
  };
}

/** Builds the raw webhook body Meta would send for this message. */
export function buildPayload(options: ReplayOptions): string {
  const { body } = messageBody(options);
  return JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        id: "0",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: {
                display_phone_number: "15556563651",
                phone_number_id: "replay",
              },
              contacts: [{ profile: { name: "Replay" }, wa_id: options.from }],
              messages: [body],
            },
          },
        ],
      },
    ],
  });
}

/** `X-Hub-Signature-256` for a body, exactly like Meta computes it. */
export function signBody(rawBody: string, appSecret: string): string {
  return `sha256=${createHmac("sha256", appSecret).update(rawBody).digest("hex")}`;
}

export interface ReplayResult {
  ok: boolean;
  status: number;
  body: string;
  messageId: string;
}

/** Posts one signed delivery to the webhook endpoint. */
export async function replay(
  options: ReplayOptions & { appSecret: string; fetchImpl?: typeof fetch },
): Promise<ReplayResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const payload = buildPayload(options);
  const { messageId } = messageBody(options);
  const response = await fetchImpl(options.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hub-signature-256": signBody(payload, options.appSecret),
    },
    body: payload,
  });
  const body = await response.text();
  return { ok: response.ok, status: response.status, body, messageId };
}

interface Args {
  to?: string;
  text?: string;
  button?: string;
  title?: string;
  url: string;
  file?: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { url: "http://localhost:8787/webhook" };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === undefined || value === undefined || !flag.startsWith("--")) continue;
    i++;
    if (flag === "--to") args.to = value;
    else if (flag === "--text") args.text = value;
    else if (flag === "--button") args.button = value;
    else if (flag === "--title") args.title = value;
    else if (flag === "--url") args.url = value;
    else if (flag === "--file") args.file = value;
  }
  return args;
}

function loadSecret(file?: string): string {
  const candidates = file ? [file] : [".dev.vars", ".env.local", ".env"];
  const found = candidates.find((candidate) => existsSync(candidate));
  const env = found ? parseEnvFile(readFileSync(found, "utf8")) : {};
  const secret = env.WHATSAPP_APP_SECRET ?? process.env.WHATSAPP_APP_SECRET;
  if (!secret) {
    throw new Error(
      `No encontré WHATSAPP_APP_SECRET en ${found ?? "los archivos .dev.vars/.env.local ni en el entorno"}`,
    );
  }
  return secret;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (!args.to) {
    console.error(
      "Falta --to <número>. Ejemplo: node scripts/replay-webhook.ts --to 573001112233",
    );
    return 2;
  }
  const appSecret = loadSecret(args.file);
  const result = await replay({
    from: args.to,
    text: args.text,
    buttonId: args.button,
    buttonTitle: args.title,
    url: args.url,
    appSecret,
  });
  console.log(`POST ${args.url} -> ${result.status} ${result.body}`);
  if (!result.ok) return 1;
  console.log(
    `Entrega firmada enviada (mensaje ${result.messageId}). Las respuestas salen por la API de WhatsApp hacia ${args.to}: ese número debe estar en la lista de permitidos del número de prueba.`,
  );
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1].split("/").pop() ?? "");
if (invokedDirectly) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(error);
      process.exit(1);
    },
  );
}
