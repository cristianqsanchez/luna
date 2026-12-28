import { Hono } from "hono";
import { spaConfigFromEnv, type Env } from "./config";
import { handleMessage, type FlowDeps } from "./flow";
import { googleCalendarProvider } from "./google/calendar";
import { understandMessage } from "./llm/intent";
import { whatsappClient } from "./whatsapp/client";
import { parseInbound, verifyChallenge, verifySignature } from "./whatsapp/webhook";

export function createFlowDeps(
  env: Env,
  fetchImpl: typeof fetch = fetch,
  now: () => number = () => Date.now(),
): FlowDeps {
  const cfg = spaConfigFromEnv(env);
  return {
    wa: whatsappClient(env, fetchImpl),
    calendar: googleCalendarProvider(env, { fetchImpl, tz: cfg.tz, now }),
    understand: (text, at) => understandMessage(env, text, at, cfg, fetchImpl),
    now,
    log: (message, detail) => console.error(`[luna] ${message}`, detail),
    info: (message, detail) => console.info(`[luna] ${message}`, detail),
  };
}

const app = new Hono<{ Bindings: Env }>();

app.get("/", (c) => c.text("luna spa assistant"));
app.get("/health", (c) => c.json({ ok: true }));

/** Meta webhook verification handshake. */
app.get("/webhook", (c) => {
  const challenge = verifyChallenge(
    new URL(c.req.url).searchParams,
    c.env.WHATSAPP_VERIFY_TOKEN ?? "",
  );
  if (challenge === null) return c.text("forbidden", 403);
  return c.text(challenge, 200);
});

/** Meta message delivery. Answers fast and does the work after responding. */
app.post("/webhook", async (c) => {
  const raw = await c.req.text();
  const signed = await verifySignature(
    raw,
    c.req.header("x-hub-signature-256") ?? null,
    c.env.WHATSAPP_APP_SECRET ?? "",
  );
  if (!signed) {
    console.warn(`[luna] webhook rechazado: firma inválida (body ${raw.length} bytes)`);
    return c.text("invalid signature", 401);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    console.warn("[luna] webhook rechazado: payload no es JSON");
    return c.text("invalid payload", 400);
  }

  const messages = parseInbound(payload);
  console.info(
    `[luna] webhook recibido: ${messages.length} mensaje(s)`,
    messages.map((message) => ({
      from: message.from,
      type: message.type,
      text: message.text,
      buttonId: message.buttonId,
    })),
  );
  const cfg = spaConfigFromEnv(c.env);
  const deps = createFlowDeps(c.env);
  const work = Promise.all(messages.map((message) => handleMessage(message, deps, cfg)));

  let scheduled = false;
  try {
    c.executionCtx.waitUntil(work);
    scheduled = true;
  } catch {
    scheduled = false;
  }
  if (!scheduled) await work;
  return c.text("EVENT_RECEIVED", 200);
});

export default app;
