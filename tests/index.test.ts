import { createHmac, generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearTokenCache } from "../src/google/calendar";
import app from "../src/index";
import type { Env } from "../src/config";
import { addDays, localDate } from "../src/time";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const env: Env = {
  WHATSAPP_TOKEN: "wa-token",
  WHATSAPP_PHONE_NUMBER_ID: "999",
  WHATSAPP_VERIFY_TOKEN: "verify-me",
  WHATSAPP_APP_SECRET: "app-secret",
  NAN_API_KEY: "nan-key",
  NAN_BASE_URL: "https://api.nan.test/v1",
  NAN_MODEL: "test-model",
  GOOGLE_SERVICE_ACCOUNT_EMAIL: "assistant@luna.iam.gserviceaccount.com",
  GOOGLE_PRIVATE_KEY: privatePem,
  GOOGLE_CALENDAR_ID: "spa@group.calendar.google.com",
  SPA_TZ: "America/Bogota",
  SPA_SLOT_MINUTES: "60",
  SPA_SPACES: "3",
};

const TODAY = localDate(Date.now(), env.SPA_TZ!);
const TOMORROW = addDays(TODAY, 1);

interface Recorded {
  url: string;
  body: Record<string, unknown>;
}

function sign(raw: string, secret = env.WHATSAPP_APP_SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
}

function inboundText(body: string, from = "573001112233"): string {
  return JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        changes: [
          {
            value: {
              messages: [{ from, id: "wamid.1", type: "text", text: { body } }],
            },
          },
        ],
      },
    ],
  });
}

function inboundButton(buttonId: string, from = "573001112233"): string {
  return JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        changes: [
          {
            value: {
              messages: [
                {
                  from,
                  id: "wamid.2",
                  type: "interactive",
                  interactive: { type: "button_reply", button_reply: { id: buttonId, title: "x" } },
                },
              ],
            },
          },
        ],
      },
    ],
  });
}

function llmAnswer(intent: Record<string, unknown>): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(intent) } }] }),
    { status: 200 },
  );
}

function stubFetch(routes: { llm?: () => Response; busy?: () => unknown } = {}) {
  const calls: Recorded[] = [];
  const impl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const target = String(url);
    const rawBody = init?.body ? String(init.body) : "";
    let body: Record<string, unknown> = {};
    try {
      body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    } catch {
      body = { form: rawBody };
    }
    calls.push({ url: target, body });

    if (target.startsWith("https://api.nan.test/v1/chat/completions")) {
      return (
        routes.llm?.() ??
        llmAnswer({ intent: "book", date: TOMORROW, time: null, period: "afternoon", service: null, reply: null })
      );
    }
    if (target === "https://oauth2.googleapis.com/token") {
      return new Response(JSON.stringify({ access_token: "tok-1", expires_in: 3600 }), { status: 200 });
    }
    if (target.endsWith("/freeBusy")) {
      return new Response(
        JSON.stringify(routes.busy?.() ?? { calendars: { [env.GOOGLE_CALENDAR_ID]: { busy: [] } } }),
        { status: 200 },
      );
    }
    if (target.includes("/events")) {
      return new Response(JSON.stringify({ id: "evt-1" }), { status: 200 });
    }
    if (target.includes("graph.facebook.com")) {
      return new Response(JSON.stringify({ messages: [{ id: "wamid.out" }] }), { status: 200 });
    }
    return new Response("unexpected", { status: 404 });
  });
  return { impl, calls };
}

function executionCtx() {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => pending.push(promise),
    passThroughOnException: () => undefined,
  } as unknown as ExecutionContext;
  return { ctx, drain: () => Promise.all(pending) };
}

async function postWebhook(raw: string, signature: string | null = sign(raw)) {
  const { ctx, drain } = executionCtx();
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signature) headers["x-hub-signature-256"] = signature;
  const response = await app.request(
    new Request("https://luna.test/webhook", { method: "POST", headers, body: raw }),
    undefined,
    env,
    ctx,
  );
  await drain();
  return response;
}

describe("webhook routes", () => {
  let calls: Recorded[];

  beforeEach(() => {
    clearTokenCache();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    calls = [];
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function mount(routes?: Parameters<typeof stubFetch>[0]) {
    const stub = stubFetch(routes);
    calls = stub.calls;
    vi.stubGlobal("fetch", stub.impl);
  }

  it("answers the Meta verification handshake", async () => {
    const ok = await app.request(
      "https://luna.test/webhook?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=98765",
      undefined,
      env,
    );
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("98765");

    const forbidden = await app.request(
      "https://luna.test/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=98765",
      undefined,
      env,
    );
    expect(forbidden.status).toBe(403);
    expect(await forbidden.text()).toBe("forbidden");
  });

  it("serves a health check", async () => {
    const response = await app.request("https://luna.test/health", undefined, env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("rejects a delivery with an invalid signature without doing any work", async () => {
    mount();
    const response = await postWebhook(inboundText("hola"), sign(inboundText("hola"), "wrong"));
    expect(response.status).toBe(401);
    expect(await response.text()).toBe("invalid signature");
    expect(calls).toEqual([]);
  });

  it("rejects a signed delivery that is not JSON", async () => {
    mount();
    const response = await postWebhook("not json");
    expect(response.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("acknowledges deliveries that carry no customer message", async () => {
    mount();
    const raw = JSON.stringify({
      entry: [{ changes: [{ value: { statuses: [{ id: "wamid.1", status: "delivered" }] } }] }],
    });
    const response = await postWebhook(raw);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("EVENT_RECEIVED");
    expect(calls).toEqual([]);
  });

  it("runs the full booking flow for an inbound text message", async () => {
    mount();
    const response = await postWebhook(inboundText("hola tienes cita para mañana en la tarde"));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("EVENT_RECEIVED");

    const llm = calls.find((c) => c.url.startsWith("https://api.nan.test/v1/chat/completions"));
    expect(llm, "LLM was called").toBeDefined();
    expect(llm!.body.model).toBe("test-model");
    const messages = llm!.body.messages as { role: string; content: string }[];
    expect(messages.at(-1)).toEqual({
      role: "user",
      content: "hola tienes cita para mañana en la tarde",
    });

    expect(calls.some((c) => c.url.endsWith("/freeBusy"))).toBe(true);

    const sends = calls.filter((c) => c.url.includes("graph.facebook.com"));
    expect(sends.some((c) => c.body.status === "read")).toBe(true);
    const interactive = sends.find((c) => c.body.type === "interactive");
    expect(interactive, "interactive message was sent").toBeDefined();
    const buttons = (
      interactive!.body.interactive as {
        action: { buttons: { reply: { id: string; title: string } }[] };
      }
    ).action.buttons.map((b) => b.reply);
    expect(buttons).toHaveLength(3);
    for (const button of buttons) {
      expect(button.id).toMatch(/^book:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
      expect(button.title.length).toBeLessThanOrEqual(20);
    }
    expect(calls.some((c) => c.url.includes("/events"))).toBe(false);
  });

  it("creates the calendar event when the customer confirms", async () => {
    mount();
    const response = await postWebhook(inboundButton(`confirm:${TOMORROW}T15:00`));
    expect(response.status).toBe(200);

    const insert = calls.find((c) => c.url.includes("/events"));
    expect(insert, "event was created").toBeDefined();
    expect(insert!.body.summary).toBe("Cita spa — 573001112233");
    expect((insert!.body.start as { dateTime: string }).dateTime).toBe(
      new Date(`${TOMORROW}T15:00:00-05:00`).toISOString(),
    );

    const confirmation = calls.find(
      (c) => c.url.includes("graph.facebook.com") && c.body.type === "text",
    );
    expect(confirmation).toBeDefined();
    expect((confirmation!.body.text as { body: string }).body).toContain("confirmada");
  });

  it("offers alternatives instead of booking when the slot is full", async () => {
    const busy = [0, 1, 2].map(() => ({
      start: new Date(`${TOMORROW}T15:00:00-05:00`).toISOString(),
      end: new Date(`${TOMORROW}T16:00:00-05:00`).toISOString(),
    }));
    mount({ busy: () => ({ calendars: { [env.GOOGLE_CALENDAR_ID]: { busy } } }) });

    const response = await postWebhook(inboundButton(`confirm:${TOMORROW}T15:00`));
    expect(response.status).toBe(200);
    expect(calls.some((c) => c.url.includes("/events"))).toBe(false);
    const interactive = calls.find(
      (c) => c.url.includes("graph.facebook.com") && c.body.type === "interactive",
    );
    expect(interactive, "alternatives were sent").toBeDefined();
  });

  it("answers with a recovery message when the LLM fails", async () => {
    mount({ llm: () => new Response("upstream down", { status: 503 }) });
    const response = await postWebhook(inboundText("hola"));
    expect(response.status).toBe(200);
    const text = calls.find((c) => c.url.includes("graph.facebook.com") && c.body.type === "text");
    expect(text, "fallback message was sent").toBeDefined();
    expect((text!.body.text as { body: string }).body).toContain("problema");
  });
});
