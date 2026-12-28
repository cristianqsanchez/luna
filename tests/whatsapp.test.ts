import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  buildButtonsPayload,
  buildTextPayload,
  truncateButtonTitle,
  whatsappClient,
} from "../src/whatsapp/client";
import { parseInbound, verifyChallenge, verifySignature } from "../src/whatsapp/webhook";

const SECRET = "test-app-secret";

const textPayload = {
  entry: [
    {
      changes: [
        {
          value: {
            messages: [
              {
                from: "573001112233",
                id: "wamid.1",
                type: "text",
                text: { body: "hola tienes cita para mañana en la tarde" },
              },
            ],
          },
        },
      ],
    },
  ],
};

describe("webhook handshake", () => {
  const params = (mode: string, token: string, challenge: string) =>
    new URLSearchParams({
      "hub.mode": mode,
      "hub.verify_token": token,
      "hub.challenge": challenge,
    });

  it("echoes the challenge when token and mode match", () => {
    expect(verifyChallenge(params("subscribe", "verify-me", "12345"), "verify-me")).toBe("12345");
  });

  it("rejects a wrong token or mode and an empty expected token", () => {
    expect(verifyChallenge(params("subscribe", "nope", "12345"), "verify-me")).toBeNull();
    expect(verifyChallenge(params("unsubscribe", "verify-me", "12345"), "verify-me")).toBeNull();
    expect(verifyChallenge(params("subscribe", "", "12345"), "")).toBeNull();
  });
});

describe("payload signature", () => {
  const body = JSON.stringify(textPayload);
  const sign = (secret: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

  it("accepts the signature computed by Meta", async () => {
    expect(await verifySignature(body, sign(SECRET), SECRET)).toBe(true);
  });

  it("rejects a tampered body, a wrong secret and a missing header", async () => {
    expect(await verifySignature(`${body} `, sign(SECRET), SECRET)).toBe(false);
    expect(await verifySignature(body, sign("other"), SECRET)).toBe(false);
    expect(await verifySignature(body, null, SECRET)).toBe(false);
    expect(await verifySignature(body, sign(SECRET), "")).toBe(false);
  });
});

describe("inbound parsing", () => {
  it("extracts a text message", () => {
    expect(parseInbound(textPayload)).toEqual([
      {
        from: "573001112233",
        messageId: "wamid.1",
        type: "text",
        text: "hola tienes cita para mañana en la tarde",
        buttonId: undefined,
        buttonTitle: undefined,
      },
    ]);
  });

  it("extracts an interactive button reply", () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    from: "573001112233",
                    id: "wamid.2",
                    type: "interactive",
                    interactive: {
                      type: "button_reply",
                      button_reply: { id: "confirm:2027-01-05T14:00", title: "Sí, confirmar" },
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const [message] = parseInbound(payload);
    expect(message?.buttonId).toBe("confirm:2027-01-05T14:00");
    expect(message?.buttonTitle).toBe("Sí, confirmar");
    expect(message?.text).toBeUndefined();
  });

  it("extracts a template quick-reply button", () => {
    const payload = {
      entry: [
        {
          changes: [
            {
              value: {
                messages: [
                  {
                    from: "573001112233",
                    id: "wamid.3",
                    type: "button",
                    button: { payload: "book:2027-01-05T15:00", text: "mar 5 · 3:00 p.m." },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const [message] = parseInbound(payload);
    expect(message?.buttonId).toBe("book:2027-01-05T15:00");
    expect(message?.buttonTitle).toBe("mar 5 · 3:00 p.m.");
  });

  it("ignores deliveries without messages", () => {
    expect(parseInbound({ entry: [{ changes: [{ value: { statuses: [{}] } }] }] })).toEqual([]);
    expect(parseInbound({})).toEqual([]);
    expect(parseInbound(null)).toEqual([]);
  });
});

describe("WhatsApp client", () => {
  const env = {
    WHATSAPP_TOKEN: "token-1",
    WHATSAPP_PHONE_NUMBER_ID: "999",
    WHATSAPP_API_VERSION: "v22.0",
  };

  function fakeFetch() {
    const calls: { url: string; init: RequestInit }[] = [];
    const impl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ messages: [{ id: "wamid.x" }] }), { status: 200 });
    });
    return { impl: impl as unknown as typeof fetch, calls };
  }

  it("sends a text message to the configured phone number", async () => {
    const { impl, calls } = fakeFetch();
    await whatsappClient(env, impl).sendText("573001112233", "hola");
    expect(calls[0]?.url).toBe("https://graph.facebook.com/v22.0/999/messages");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual(buildTextPayload("573001112233", "hola"));
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe("Bearer token-1");
  });

  it("sends at most three reply buttons and truncates long titles", async () => {
    const { impl, calls } = fakeFetch();
    await whatsappClient(env, impl).sendButtons("573001112233", "Elige una hora", [
      { id: "a", title: "mar 5 · 9:00 a.m." },
      { id: "b", title: "un título larguísimo que excede el límite" },
      { id: "c", title: "mar 5 · 3:00 p.m." },
      { id: "d", title: "mar 5 · 4:00 p.m." },
    ]);
    const payload = JSON.parse(String(calls[0]?.init.body)) as ReturnType<typeof buildButtonsPayload>;
    const interactive = payload.interactive as {
      action: { buttons: { reply: { id: string; title: string } }[] };
    };
    const buttons = interactive.action.buttons.map((b) => b.reply);
    expect(buttons).toHaveLength(3);
    expect(buttons.map((b) => b.id)).toEqual(["a", "b", "c"]);
    for (const button of buttons) expect(button.title.length).toBeLessThanOrEqual(20);
    expect(truncateButtonTitle("mar 5 · 9:00 a.m.")).toBe("mar 5 · 9:00 a.m.");
  });

  it("falls back to text when no button is given and marks messages read", async () => {
    const { impl, calls } = fakeFetch();
    const client = whatsappClient(env, impl);
    await client.sendButtons("573001112233", "hola", []);
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual(buildTextPayload("573001112233", "hola"));
    await client.markRead("wamid.1");
    expect(JSON.parse(String(calls[1]?.init.body))).toEqual({
      messaging_product: "whatsapp",
      status: "read",
      message_id: "wamid.1",
    });
  });

  it("surfaces a Graph API error and refuses to run without bindings", async () => {
    const failing = (async () => new Response("nope", { status: 401 })) as unknown as typeof fetch;
    await expect(whatsappClient(env, failing).sendText("1", "hola")).rejects.toThrow(
      /WhatsApp API 401/,
    );
    await expect(
      whatsappClient({}, failing).sendText("1", "hola"),
    ).rejects.toThrow(/Missing binding WHATSAPP_TOKEN/);
  });
});
