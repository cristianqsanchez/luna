/**
 * Turns a free-form WhatsApp message into a validated booking intent.
 */
import type { Env, SpaConfig } from "../config";
import { isIsoDate, isIsoTime, localDate, localTime } from "../time";
import { chatCompletion, type ChatMessage } from "./nan";

export type IntentKind = "book" | "info" | "other";
export type IntentPeriod = "morning" | "afternoon" | "evening" | "any";

export interface BookingIntent {
  intent: IntentKind;
  /** Local date `YYYY-MM-DD` the customer asked for, when stated. */
  date: string | null;
  /** Exact local time `HH:mm` the customer asked for, when stated. */
  time: string | null;
  /** Part of the day asked for, when stated. */
  period: IntentPeriod | null;
  service: string | null;
  /** Assistant wording for non-booking intents. */
  reply: string | null;
}

export class IntentParseError extends Error {}

const DAY_NAMES = [
  "domingo",
  "lunes",
  "martes",
  "miércoles",
  "jueves",
  "viernes",
  "sábado",
];

const INTENTS: readonly IntentKind[] = ["book", "info", "other"];
const PERIODS: readonly IntentPeriod[] = ["morning", "afternoon", "evening", "any"];

function hhmm(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

function weekdayName(date: string): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return DAY_NAMES[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] ?? "";
}

function describeHours(cfg: SpaConfig): string {
  return cfg.hours
    .map((w) => `${DAY_NAMES[w.day]} ${hhmm(w.openMin)}-${hhmm(w.closeMin)}`)
    .join(", ");
}

const SYSTEM_RULES = [
  'Eres el asistente de reservas de un spa. Extrae la intención del mensaje del cliente.',
  'Responde SOLO con un objeto JSON, sin texto adicional, con estas claves exactas:',
  '{"intent":"book"|"info"|"other","date":"YYYY-MM-DD"|null,"time":"HH:mm"|null,"period":"morning"|"afternoon"|"evening"|"any"|null,"service":string|null,"reply":string|null}',
  'Reglas:',
  '- "intent":"book" cuando el cliente pide, cambia o confirma una cita; "info" cuando pregunta por servicios, precios u horarios; "other" para saludos o temas ajenos.',
  '- "date": fecha local de la cita en formato YYYY-MM-DD, o null si no la menciona. Resuelve fechas relativas ("mañana", "el viernes") con la fecha actual que se te da.',
  '- "time": hora exacta en formato de 24 horas HH:mm solo si el cliente la menciona.',
  '- "period": "morning" antes de las 12:00, "afternoon" entre 12:00 y 17:00, "evening" después de las 17:00, "any" si habla del día completo, o null si no indicó momento del día.',
  '- "service": el servicio mencionado, o null.',
  '- "reply": respuesta breve y amable en español cuando "intent" no es "book"; si es "book", null.',
].join("\n");

/** System + user messages handed to the LLM. */
export function buildIntentPrompt(message: string, now: number, cfg: SpaConfig): ChatMessage[] {
  const date = localDate(now, cfg.tz);
  const time = localTime(now, cfg.tz);
  const system = [
    SYSTEM_RULES,
    `Fecha y hora actual local: ${weekdayName(date)} ${date} ${time} (${cfg.tz}).`,
    `Horario de atención: ${describeHours(cfg)}. Cada cita dura ${cfg.slotMinutes} minutos.`,
  ].join("\n");
  return [
    { role: "system", content: system },
    { role: "user", content: message },
  ];
}

function extractJsonObject(raw: string): Record<string, unknown> {
  const cleaned = raw.replace(/```(?:json)?/gi, "").trim();
  const parse = (candidate: string): Record<string, unknown> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      throw new IntentParseError("La respuesta no es JSON válido");
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new IntentParseError("La respuesta no es un objeto JSON");
    }
    return parsed as Record<string, unknown>;
  };
  try {
    return parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start === -1 || end <= start) throw new IntentParseError("La respuesta no es JSON");
    return parse(cleaned.slice(start, end + 1));
  }
}

function asIntent(value: unknown): IntentKind {
  if (typeof value === "string" && (INTENTS as readonly string[]).includes(value)) {
    return value as IntentKind;
  }
  throw new IntentParseError(`Intención desconocida: ${String(value)}`);
}

/** Validates the model answer; unusable optional fields degrade to null. */
export function parseIntent(raw: string): BookingIntent {
  const data = extractJsonObject(raw);
  const date = typeof data.date === "string" && isIsoDate(data.date) ? data.date : null;
  const time = typeof data.time === "string" && isIsoTime(data.time) ? data.time : null;
  const period =
    typeof data.period === "string" && (PERIODS as readonly string[]).includes(data.period)
      ? (data.period as IntentPeriod)
      : null;
  const service =
    typeof data.service === "string" && data.service.trim() ? data.service.trim() : null;
  const reply = typeof data.reply === "string" && data.reply.trim() ? data.reply.trim() : null;
  return { intent: asIntent(data.intent), date, time, period, service, reply };
}

/** Asks the LLM what the customer wants and returns the validated intent. */
export async function understandMessage(
  env: Partial<Env>,
  message: string,
  now: number,
  cfg: SpaConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<BookingIntent> {
  const raw = await chatCompletion(
    env,
    buildIntentPrompt(message, now, cfg),
    { jsonMode: true },
    fetchImpl,
  );
  return parseIntent(raw);
}
