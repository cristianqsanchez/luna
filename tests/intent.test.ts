import { describe, expect, it, vi } from "vitest";
import { defaultSpaConfig } from "../src/config";
import { chatCompletion, nanBaseUrl } from "../src/llm/nan";
import { IntentParseError, parseIntent, understandMessage, buildIntentPrompt } from "../src/llm/intent";

const cfg = defaultSpaConfig;
// Tuesday 2027-01-05 09:30 local in Bogota
const NOW = Date.UTC(2027, 0, 5, 14, 30);

const env = { NAN_API_KEY: "nan-key", NAN_BASE_URL: "https://api.nan.test/v1", NAN_MODEL: "test-model" };

describe("intent prompt", () => {
  it("pins the current local date, time, timezone and opening hours", () => {
    const [system, user] = buildIntentPrompt("hola tienes cita para mañana en la tarde", NOW, cfg);
    expect(system?.role).toBe("system");
    expect(system?.content).toContain("2027-01-05");
    expect(system?.content).toContain("09:30");
    expect(system?.content).toContain("America/Bogota");
    expect(system?.content).toContain("09:00");
    expect(system?.content).toContain("19:00");
    expect(system?.content).toContain("60");
    expect(user).toEqual({ role: "user", content: "hola tienes cita para mañana en la tarde" });
  });
});

describe("intent parsing", () => {
  it("accepts plain JSON and markdown-fenced JSON with surrounding prose", () => {
    const plain = parseIntent(
      '{"intent":"book","date":"2027-01-06","time":null,"period":"afternoon","service":"masaje","reply":null}',
    );
    expect(plain).toEqual({
      intent: "book",
      date: "2027-01-06",
      time: null,
      period: "afternoon",
      service: "masaje",
      reply: null,
    });
    const fenced = parseIntent('Claro:\n```json\n{"intent":"book","date":"2027-01-06","time":"15:00"}\n```');
    expect(fenced.time).toBe("15:00");
    expect(fenced.period).toBeNull();
  });

  it("coerces impossible dates, times, periods and services to null", () => {
    const parsed = parseIntent(
      '{"intent":"book","date":"2027-02-30","time":"25:99","period":"dawn","service":7,"reply":null}',
    );
    expect(parsed).toEqual({
      intent: "book",
      date: null,
      time: null,
      period: null,
      service: null,
      reply: null,
    });
  });

  it("keeps a numeric period as any and an explicit reply for non-booking intents", () => {
    const parsed = parseIntent(
      '{"intent":"info","date":null,"time":null,"period":"any","service":null,"reply":"Atendemos de 9 a 19"}',
    );
    expect(parsed.intent).toBe("info");
    expect(parsed.period).toBe("any");
    expect(parsed.reply).toBe("Atendemos de 9 a 19");
  });

  it("rejects non-JSON and unknown intent values", () => {
    expect(() => parseIntent("no puedo ayudarte")).toThrow(IntentParseError);
    expect(() => parseIntent('{"intent":"reschedule"}')).toThrow(IntentParseError);
    expect(() => parseIntent('{"date":"2027-01-06"}')).toThrow(IntentParseError);
  });
});

describe("nan chat completions", () => {
  it("normalises the base URL", () => {
    expect(nanBaseUrl({})).toBe("https://api.nan.builders/v1");
    expect(nanBaseUrl({ NAN_BASE_URL: "https://api.nan.test/v1/" })).toBe("https://api.nan.test/v1");
  });

  it("posts an OpenAI-compatible request and returns the message content", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const impl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return new Response(
        JSON.stringify({ choices: [{ message: { role: "assistant", content: '{"ok":true}' } }] }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const content = await chatCompletion(
      env,
      [{ role: "user", content: "hola" }],
      { jsonMode: true },
      impl,
    );
    expect(content).toBe('{"ok":true}');
    expect(calls[0]?.url).toBe("https://api.nan.test/v1/chat/completions");
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toBe("Bearer nan-key");
    expect(JSON.parse(String(calls[0]?.init.body))).toMatchObject({
      model: "test-model",
      messages: [{ role: "user", content: "hola" }],
      response_format: { type: "json_object" },
    });
  });

  it("surfaces transport errors and malformed answers", async () => {
    const failing = (async () =>
      new Response("rate limited", { status: 429 })) as unknown as typeof fetch;
    await expect(chatCompletion(env, [], {}, failing)).rejects.toThrow(/nan API 429/);

    const empty = (async () =>
      new Response(JSON.stringify({ choices: [] }), { status: 200 })) as unknown as typeof fetch;
    await expect(chatCompletion(env, [], {}, empty)).rejects.toThrow(/no content/);

    await expect(
      chatCompletion({ ...env, NAN_API_KEY: "" }, [], {}, empty),
    ).rejects.toThrow(/Missing binding NAN_API_KEY/);
  });

  it("turns a customer message into a validated intent", async () => {
    const impl = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '{"intent":"book","date":"2027-01-06","time":null,"period":"afternoon","service":null,"reply":null}',
              },
            },
          ],
        }),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;

    const intent = await understandMessage(env, "hola tienes cita para mañana en la tarde", NOW, cfg, impl);
    expect(intent).toEqual({
      intent: "book",
      date: "2027-01-06",
      time: null,
      period: "afternoon",
      service: null,
      reply: null,
    });
  });
});
