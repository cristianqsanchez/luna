import { createVerify, generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearTokenCache,
  googleCalendarProvider,
  pemToPkcs8,
  signServiceAccountJwt,
} from "../src/google/calendar";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();

const env = {
  GOOGLE_SERVICE_ACCOUNT_EMAIL: "assistant@luna.iam.gserviceaccount.com",
  GOOGLE_PRIVATE_KEY: privatePem,
  GOOGLE_CALENDAR_ID: "spa@group.calendar.google.com",
  SPA_TZ: "America/Bogota",
};

function decodeSegment(segment: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

describe("service account JWT", () => {
  it("signs a verifiable RS256 assertion with the calendar scope", async () => {
    const jwt = await signServiceAccountJwt(env.GOOGLE_SERVICE_ACCOUNT_EMAIL, privatePem, 1_800_000_000);
    const [header, claims, signature] = jwt.split(".") as [string, string, string];
    expect(decodeSegment(header)).toEqual({ alg: "RS256", typ: "JWT" });
    expect(decodeSegment(claims)).toEqual({
      iss: env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
      scope: "https://www.googleapis.com/auth/calendar",
      aud: "https://oauth2.googleapis.com/token",
      iat: 1_800_000_000,
      exp: 1_800_003_600,
    });
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${header}.${claims}`);
    expect(verifier.verify(publicPem, Buffer.from(signature, "base64url"))).toBe(true);
  });

  it("accepts escaped newlines in the private key", () => {
    const escaped = privatePem.replace(/\n/g, "\\n");
    expect(Buffer.from(pemToPkcs8(escaped)).toString("base64")).toBe(
      Buffer.from(pemToPkcs8(privatePem)).toString("base64"),
    );
    expect(() => pemToPkcs8("")).toThrow(/empty/);
  });
});

interface Recorded {
  url: string;
  body: unknown;
  headers: Record<string, string>;
}

function fakeGoogle(handlers: {
  freeBusy?: (body: unknown) => unknown;
  insert?: (body: unknown) => unknown;
  tokenStatus?: number;
} = {}) {
  const calls: Recorded[] = [];
  const impl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const target = String(url);
    const rawBody = init?.body ? String(init.body) : "";
    calls.push({
      url: target,
      body: target.endsWith("/token") ? new URLSearchParams(rawBody) : JSON.parse(rawBody || "null"),
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    if (target.endsWith("/token")) {
      if (handlers.tokenStatus && handlers.tokenStatus >= 400) {
        return new Response("invalid_grant", { status: handlers.tokenStatus });
      }
      return new Response(JSON.stringify({ access_token: "tok-1", expires_in: 3600 }), { status: 200 });
    }
    if (target.endsWith("/freeBusy")) {
      return new Response(JSON.stringify(handlers.freeBusy?.(JSON.parse(rawBody || "null")) ?? {}), { status: 200 });
    }
    if (target.includes("/events")) {
      return new Response(JSON.stringify(handlers.insert?.(JSON.parse(rawBody || "null")) ?? {}), { status: 200 });
    }
    return new Response("unexpected", { status: 404 });
  });
  return { impl: impl as unknown as typeof fetch, calls };
}

describe("Google Calendar provider", () => {
  beforeEach(() => clearTokenCache());

  it("exchanges the assertion for a token and caches it across calls", async () => {
    const { impl, calls } = fakeGoogle({
      freeBusy: () => ({ calendars: { [env.GOOGLE_CALENDAR_ID]: { busy: [] } } }),
    });
    const calendar = googleCalendarProvider(env, { fetchImpl: impl, now: () => 1_800_000_000_000 });
    await calendar.busy(new Date("2027-01-05T14:00:00Z"), new Date("2027-01-06T14:00:00Z"));
    await calendar.busy(new Date("2027-01-05T14:00:00Z"), new Date("2027-01-06T14:00:00Z"));
    const tokenCalls = calls.filter((c) => c.url.endsWith("/token"));
    expect(tokenCalls).toHaveLength(1);
    const params = tokenCalls[0]!.body as URLSearchParams;
    expect(params.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    expect(params.get("assertion")?.split(".")).toHaveLength(3);
  });

  it("maps freebusy intervals to epoch milliseconds", async () => {
    const { impl, calls } = fakeGoogle({
      freeBusy: () => ({
        calendars: {
          [env.GOOGLE_CALENDAR_ID]: {
            busy: [{ start: "2027-01-05T15:00:00Z", end: "2027-01-05T16:00:00Z" }],
          },
        },
      }),
    });
    const calendar = googleCalendarProvider(env, { fetchImpl: impl });
    const busy = await calendar.busy(new Date("2027-01-05T14:00:00Z"), new Date("2027-01-06T14:00:00Z"));
    expect(busy).toEqual([
      { start: Date.parse("2027-01-05T15:00:00Z"), end: Date.parse("2027-01-05T16:00:00Z") },
    ]);
    const request = calls.filter((c) => c.url.endsWith("/freeBusy"))[0]!;
    expect(request.body).toEqual({
      timeMin: "2027-01-05T14:00:00.000Z",
      timeMax: "2027-01-06T14:00:00.000Z",
      items: [{ id: env.GOOGLE_CALENDAR_ID }],
    });
    expect(request.headers.authorization).toBe("Bearer tok-1");
  });

  it("creates a booking event in the spa timezone", async () => {
    const { impl, calls } = fakeGoogle({ insert: () => ({ id: "evt-1", htmlLink: "https://cal/e" }) });
    const calendar = googleCalendarProvider(env, { fetchImpl: impl });
    const created = await calendar.createEvent({
      title: "Cita spa — 573001112233",
      description: "Reserva creada por el asistente de WhatsApp",
      start: new Date("2027-01-05T19:00:00Z"),
      end: new Date("2027-01-05T20:00:00Z"),
    });
    expect(created).toEqual({ id: "evt-1", htmlLink: "https://cal/e" });
    const request = calls.filter((c) => c.url.includes("/events"))[0]!;
    expect(request.url).toContain(
      `/calendars/${encodeURIComponent(env.GOOGLE_CALENDAR_ID)}/events`,
    );
    expect(request.body).toEqual({
      summary: "Cita spa — 573001112233",
      description: "Reserva creada por el asistente de WhatsApp",
      start: { dateTime: "2027-01-05T19:00:00.000Z", timeZone: "America/Bogota" },
      end: { dateTime: "2027-01-05T20:00:00.000Z", timeZone: "America/Bogota" },
    });
  });

  it("fails loudly when the exchange, the calendar answer or the insert breaks", async () => {
    const denied = fakeGoogle({ tokenStatus: 400 });
    await expect(
      googleCalendarProvider(env, { fetchImpl: denied.impl }).busy(new Date(), new Date()),
    ).rejects.toThrow(/Google token exchange 400/);

    const empty = fakeGoogle({ freeBusy: () => ({ calendars: {} }) });
    await expect(
      googleCalendarProvider(env, { fetchImpl: empty.impl }).busy(new Date(), new Date()),
    ).rejects.toThrow(/no entry/);

    const noId = fakeGoogle({ insert: () => ({}) });
    await expect(
      googleCalendarProvider(env, { fetchImpl: noId.impl }).createEvent({
        title: "t",
        description: "d",
        start: new Date(),
        end: new Date(),
      }),
    ).rejects.toThrow(/no id/);

    await expect(
      googleCalendarProvider({ ...env, GOOGLE_CALENDAR_ID: "" }, { fetchImpl: noId.impl }).busy(
        new Date(),
        new Date(),
      ),
    ).rejects.toThrow(/Missing binding GOOGLE_CALENDAR_ID/);
  });
});
