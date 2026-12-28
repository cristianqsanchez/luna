/**
 * Google Calendar provider backed by a service account shared into the spa
 * calendar. Signs its own RS256 JWT, exchanges it for an access token and
 * caches that token in isolate memory.
 */
import type { Env } from "../config";
import type { BusyInterval } from "../slots";

export interface CalendarEventInput {
  title: string;
  description: string;
  start: Date;
  end: Date;
}

export interface CalendarProvider {
  /** Busy intervals of the spa calendar inside the given window. */
  busy(timeMin: Date, timeMax: Date): Promise<BusyInterval[]>;
  createEvent(event: CalendarEventInput): Promise<{ id: string; htmlLink?: string }>;
}

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/calendar";
const CALENDAR_BASE = "https://www.googleapis.com/calendar/v3";
const TOKEN_TTL_MS = 3600_000;
const TOKEN_REFRESH_MARGIN_MS = 60_000;

function base64Url(input: string | Uint8Array): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Converts a PKCS#8 PEM key (escaped newlines allowed) to DER bytes. */
export function pemToPkcs8(pem: string): Uint8Array {
  const body = pem
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN [^-]+-----/, "")
    .replace(/-----END [^-]+-----/, "")
    .replace(/\s+/g, "");
  if (!body) throw new Error("Google private key is empty");
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Signs the JWT Google service accounts use to exchange for an access token. */
export async function signServiceAccountJwt(
  email: string,
  privateKeyPem: string,
  nowSeconds: number,
  subtle: SubtleCrypto = crypto.subtle,
): Promise<string> {
  const header = { alg: "RS256", typ: "JWT" };
  const claims = {
    iss: email,
    scope: SCOPE,
    aud: TOKEN_URL,
    iat: nowSeconds,
    exp: nowSeconds + Math.floor(TOKEN_TTL_MS / 1000),
  };
  const unsigned = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(claims))}`;
  const key = await subtle.importKey(
    "pkcs8",
    pemToPkcs8(privateKeyPem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(unsigned),
  );
  return `${unsigned}.${base64Url(new Uint8Array(signature))}`;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

const tokenCache = new Map<string, CachedToken>();

/** Test seam: forget cached access tokens. */
export function clearTokenCache(): void {
  tokenCache.clear();
}

export interface CalendarOptions {
  fetchImpl?: typeof fetch;
  subtle?: SubtleCrypto;
  now?: () => number;
  /** Timezone stamped on created events. */
  tz?: string;
}

function required(env: Partial<Env>, key: keyof Env): string {
  const value = env[key];
  if (!value) throw new Error(`Missing binding ${String(key)}`);
  return value;
}

export function googleCalendarProvider(
  env: Partial<Env>,
  options: CalendarOptions = {},
): CalendarProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const subtle = options.subtle ?? crypto.subtle;
  const now = options.now ?? (() => Date.now());
  const tz = options.tz ?? env.SPA_TZ ?? "America/Bogota";

  async function accessToken(): Promise<string> {
    const email = required(env, "GOOGLE_SERVICE_ACCOUNT_EMAIL");
    const cached = tokenCache.get(email);
    if (cached && cached.expiresAt > now() + TOKEN_REFRESH_MARGIN_MS) return cached.token;

    const jwt = await signServiceAccountJwt(
      email,
      required(env, "GOOGLE_PRIVATE_KEY"),
      Math.floor(now() / 1000),
      subtle,
    );
    const response = await fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: jwt,
      }).toString(),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`Google token exchange ${response.status}: ${detail.slice(0, 300)}`);
    }
    const data = (await response.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) throw new Error("Google token response has no access_token");
    tokenCache.set(email, {
      token: data.access_token,
      expiresAt: now() + (data.expires_in ?? 3600) * 1000,
    });
    return data.access_token;
  }

  async function authorizedPost(url: string, body: unknown): Promise<unknown> {
    const token = await accessToken();
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`Google Calendar ${response.status}: ${detail.slice(0, 300)}`);
    }
    return response.json();
  }

  return {
    async busy(timeMin, timeMax) {
      const calendarId = required(env, "GOOGLE_CALENDAR_ID");
      const data = (await authorizedPost(`${CALENDAR_BASE}/freeBusy`, {
        timeMin: timeMin.toISOString(),
        timeMax: timeMax.toISOString(),
        items: [{ id: calendarId }],
      })) as {
        calendars?: Record<string, { busy?: { start?: string; end?: string }[] }>;
      };
      const entry = data.calendars?.[calendarId];
      if (!entry) throw new Error(`Google freeBusy returned no entry for ${calendarId}`);
      return (entry.busy ?? [])
        .map((interval) => ({
          start: Date.parse(interval.start ?? ""),
          end: Date.parse(interval.end ?? ""),
        }))
        .filter((interval) => Number.isFinite(interval.start) && Number.isFinite(interval.end));
    },

    async createEvent(event) {
      const calendarId = required(env, "GOOGLE_CALENDAR_ID");
      const data = (await authorizedPost(
        `${CALENDAR_BASE}/calendars/${encodeURIComponent(calendarId)}/events`,
        {
          summary: event.title,
          description: event.description,
          start: { dateTime: event.start.toISOString(), timeZone: tz },
          end: { dateTime: event.end.toISOString(), timeZone: tz },
        },
      )) as { id?: string; htmlLink?: string };
      if (!data.id) throw new Error("Google Calendar event insert returned no id");
      return { id: data.id, htmlLink: data.htmlLink };
    },
  };
}
