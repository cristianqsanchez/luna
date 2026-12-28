#!/usr/bin/env node
/**
 * Validates the Worker's environment variables, first by shape and then (unless
 * --offline) against the real WhatsApp, nan and Google endpoints.
 *
 * Usage:
 *   node scripts/check-env.ts                 # reads .dev.vars (or .env.local / process.env)
 *   node scripts/check-env.ts --offline       # shape checks only, no network
 *   node scripts/check-env.ts --file <path>   # read another dotenv file
 *
 * Secrets are never printed: only a short prefix and the length.
 */
import { createPrivateKey, createSign } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

export type Status = "ok" | "missing" | "invalid";

export interface Check {
  name: string;
  status: Status;
  detail: string;
}

export interface LiveResult {
  name: string;
  ok: boolean;
  detail: string;
}

type Env = Record<string, string | undefined>;

const REQUIRED = [
  "WHATSAPP_TOKEN",
  "WHATSAPP_PHONE_NUMBER_ID",
  "WHATSAPP_VERIFY_TOKEN",
  "WHATSAPP_APP_SECRET",
  "NAN_API_KEY",
  "GOOGLE_SERVICE_ACCOUNT_EMAIL",
  "GOOGLE_PRIVATE_KEY",
  "GOOGLE_CALENDAR_ID",
] as const;

/** Short non-reversible hint for a secret value. */
export function mask(value: string | undefined): string {
  if (!value) return "(vacío)";
  return `${value.length <= 8 ? "" : value.slice(0, 4)}… (len ${value.length})`;
}

export function parseEnvFile(text: string): Env {
  const out: Env = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice("export ".length) : line;
    const separator = body.indexOf("=");
    if (separator === -1) continue;
    const key = body.slice(0, separator).trim();
    let value = body.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length > 1) ||
      (value.startsWith("'") && value.endsWith("'") && value.length > 1)
    ) {
      value = value.slice(1, -1);
    }
    if (key) out[key] = value;
  }
  return out;
}

function check(env: Env, name: string, rule: (value: string) => string | null): Check {
  const value = env[name]?.trim();
  if (!value) return { name, status: "missing", detail: "falta la variable" };
  const problem = rule(value);
  return problem
    ? { name, status: "invalid", detail: problem }
    : { name, status: "ok", detail: mask(value) };
}

/** Shape checks for the required and optional variables. */
export function checkFormat(env: Env): Check[] {
  const checks: Check[] = [
    check(env, "WHATSAPP_TOKEN", (v) =>
      v.startsWith("EAA") && v.length >= 60 ? null : "un token de Meta empieza con EAA y es largo",
    ),
    check(env, "WHATSAPP_PHONE_NUMBER_ID", (v) =>
      /^\d{5,20}$/.test(v) ? null : "debe ser el id numérico del número, no el número",
    ),
    check(env, "WHATSAPP_VERIFY_TOKEN", (v) =>
      v.length >= 8 && !/\s/.test(v) ? null : "al menos 8 caracteres y sin espacios",
    ),
    check(env, "WHATSAPP_APP_SECRET", (v) =>
      /^[0-9a-f]{32}$/i.test(v) ? null : "debe ser el App secret (32 caracteres hexadecimales)",
    ),
    check(env, "NAN_API_KEY", (v) => (/\s/.test(v) ? "no debe tener espacios" : null)),
    check(env, "GOOGLE_SERVICE_ACCOUNT_EMAIL", (v) =>
      /@[a-z0-9-]+\.iam\.gserviceaccount\.com$/i.test(v)
        ? null
        : "debe ser el client_email de la service account",
    ),
    check(env, "GOOGLE_PRIVATE_KEY", (v) => {
      const pem = v.replace(/\\n/g, "\n");
      if (!pem.includes("BEGIN PRIVATE KEY")) return "debe ser una llave PKCS#8 (BEGIN PRIVATE KEY)";
      try {
        createPrivateKey(pem);
        return null;
      } catch {
        return "la llave privada no se puede leer como PKCS#8";
      }
    }),
    check(env, "GOOGLE_CALENDAR_ID", (v) =>
      /\s/.test(v) ? "no debe tener espacios" : null,
    ),
  ];

  if (env.SPA_TZ?.trim()) {
    checks.push(
      check(env, "SPA_TZ", (v) => {
        try {
          new Intl.DateTimeFormat("en-US", { timeZone: v });
          return null;
        } catch {
          return "no es una zona IANA válida (ej. America/Bogota)";
        }
      }),
    );
  }
  for (const name of ["SPA_SLOT_MINUTES", "SPA_SPACES"] as const) {
    if (env[name]?.trim()) {
      checks.push(
        check(env, name, (v) => (/^\d+$/.test(v) && Number(v) > 0 ? null : "debe ser un entero positivo")),
      );
    }
  }
  return checks;
}

function base64Url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

async function googleToken(env: Env, fetchImpl: typeof fetch): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64Url(
    JSON.stringify({
      iss: env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
      scope: "https://www.googleapis.com/auth/calendar",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    }),
  )}`;
  const signer = createSign("RSA-SHA256");
  signer.update(unsigned);
  const assertion = `${unsigned}.${signer.sign((env.GOOGLE_PRIVATE_KEY ?? "").replace(/\\n/g, "\n")).toString("base64url")}`;
  const response = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }).toString(),
  });
  if (!response.ok) throw new Error(`token exchange ${response.status}: ${await response.text()}`);
  const data = (await response.json()) as { access_token?: string };
  if (!data.access_token) throw new Error("la respuesta no trae access_token");
  return data.access_token;
}

/** Performs the real API calls that prove each credential works. */
export async function liveChecks(env: Env, fetchImpl: typeof fetch = fetch): Promise<LiveResult[]> {
  const results: LiveResult[] = [];

  // WhatsApp: the token must be able to read the configured phone number.
  try {
    const response = await fetchImpl(
      `https://graph.facebook.com/v22.0/${env.WHATSAPP_PHONE_NUMBER_ID}?fields=display_phone_number,verified_name`,
      { headers: { authorization: `Bearer ${env.WHATSAPP_TOKEN}` } },
    );
    if (!response.ok) {
      results.push({ name: "WhatsApp", ok: false, detail: `Graph API ${response.status}: ${(await response.text()).slice(0, 200)}` });
    } else {
      const data = (await response.json()) as { display_phone_number?: string; verified_name?: string };
      results.push({
        name: "WhatsApp",
        ok: true,
        detail: `${data.verified_name ?? "cuenta"} · ${data.display_phone_number ?? "número"}`,
      });
    }
  } catch (error) {
    results.push({ name: "WhatsApp", ok: false, detail: String(error) });
  }

  // nan: one tiny completion proves the key, the base URL and the model.
  try {
    const base = (env.NAN_BASE_URL?.trim() || "https://api.nan.builders/v1").replace(/\/+$/, "");
    const response = await fetchImpl(`${base}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.NAN_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: env.NAN_MODEL?.trim() || "deepseek-v4-flash",
        messages: [{ role: "user", content: "ping" }],
        temperature: 0,
      }),
    });
    results.push(
      response.ok
        ? { name: "nan LLM", ok: true, detail: `${base} · modelo ${env.NAN_MODEL?.trim() || "deepseek-v4-flash"}` }
        : { name: "nan LLM", ok: false, detail: `HTTP ${response.status}: ${(await response.text()).slice(0, 200)}` },
    );
  } catch (error) {
    results.push({ name: "nan LLM", ok: false, detail: String(error) });
  }

  // Google: token exchange plus a free/busy read proves the key and the calendar sharing.
  try {
    const token = await googleToken(env, fetchImpl);
    const from = new Date();
    const to = new Date(from.getTime() + 86_400_000);
    const response = await fetchImpl("https://www.googleapis.com/calendar/v3/freeBusy", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        timeMin: from.toISOString(),
        timeMax: to.toISOString(),
        items: [{ id: env.GOOGLE_CALENDAR_ID }],
      }),
    });
    if (!response.ok) {
      results.push({ name: "Google Calendar", ok: false, detail: `HTTP ${response.status}: ${(await response.text()).slice(0, 200)}` });
    } else {
      const data = (await response.json()) as {
        calendars?: Record<string, { busy?: unknown[]; errors?: unknown[] }>;
      };
      const entry = data.calendars?.[env.GOOGLE_CALENDAR_ID ?? ""];
      if (!entry) {
        results.push({
          name: "Google Calendar",
          ok: false,
          detail: "la service account no ve ese calendario: compártelo con 'Make changes to events'",
        });
      } else if (entry.errors?.length) {
        const reasons = JSON.stringify(entry.errors);
        const detail = reasons.includes("notFound")
          ? `el calendario no es visible para ${env.GOOGLE_SERVICE_ACCOUNT_EMAIL}: compártelo en Google Calendar con permiso 'Make changes to events' y revisa que el id sea el correcto`
          : `Google freeBusy devolvió errores: ${reasons.slice(0, 200)}`;
        results.push({ name: "Google Calendar", ok: false, detail });
      } else {
        results.push({
          name: "Google Calendar",
          ok: true,
          detail: `calendario accesible (${entry.busy?.length ?? 0} bloques ocupados en 24 h)`,
        });
      }
    }
  } catch (error) {
    results.push({ name: "Google Calendar", ok: false, detail: String(error) });
  }

  results.push({
    name: "App secret",
    ok: true,
    detail: "solo forma: Meta únicamente lo confirma al firmar un webhook real",
  });
  return results;
}

function loadEnv(file?: string): { env: Env; source: string } {
  const candidates = file ? [file] : [".dev.vars", ".env.local", ".env"];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) return { env: { ...process.env }, source: "process.env" };
  const fromFile = parseEnvFile(readFileSync(found, "utf8"));
  return { env: { ...fromFile, ...process.env }, source: found };
}

function pad(value: string, width: number): string {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const offline = args.includes("--offline");
  const fileIndex = args.indexOf("--file");
  const explicitFile = fileIndex === -1 ? undefined : args[fileIndex + 1];

  const { env, source } = loadEnv(explicitFile);
  console.log(`Revisando variables de ${source}${offline ? " (modo sin red)" : ""}\n`);

  const format = checkFormat(env);
  for (const item of format) {
    const icon = item.status === "ok" ? "OK  " : item.status === "missing" ? "FALTA" : "MAL  ";
    console.log(`${icon}  ${pad(item.name, 28)} ${item.detail}`);
  }

  const invalid = format.filter((item) => item.status !== "ok");
  const requiredMissing = REQUIRED.filter(
    (name) => !env[name]?.trim() && !format.some((item) => item.name === name),
  );

  let liveFailures = 0;
  if (!offline) {
    console.log("\nPruebas contra las APIs:");
    for (const result of await liveChecks(env)) {
      if (!result.ok) liveFailures++;
      console.log(`${result.ok ? "OK  " : "FALLA"}  ${pad(result.name, 28)} ${result.detail}`);
    }
  }

  console.log(
    `\nResumen: ${format.length - invalid.length}/${format.length} con forma válida, ` +
      `${invalid.length} con problema, ${liveFailures} fallas de API.`,
  );
  return invalid.length === 0 && liveFailures === 0 && requiredMissing.length === 0 ? 0 : 1;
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
