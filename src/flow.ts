/**
 * Conversation flow: intent -> availability -> confirmation CTA or the three
 * nearest available spaces -> booking on the calendar.
 *
 * Button ids carry the whole state (`confirm:<slot>`, `book:<slot>`, `more:<slot>`),
 * so no conversation storage is needed.
 */
import type { SpaConfig } from "./config";
import type { CalendarProvider } from "./google/calendar";
import type { BookingIntent } from "./llm/intent";
import {
  availableSlots,
  bookingsInSlot,
  formatDayLabel,
  formatSlotButton,
  formatSlotLabel,
  isSlotAvailable,
  nearestSlots,
  parseSlotKey,
  slotInstant,
  slotKey,
  slotsForDay,
  slotsInPeriod,
  type BusyInterval,
  type Period,
  type Slot,
} from "./slots";
import { localDate, localToInstant } from "./time";
import type { WaButton, WhatsappClient } from "./whatsapp/client";
import type { InboundMessage } from "./whatsapp/webhook";

export interface FlowDeps {
  wa: WhatsappClient;
  calendar: CalendarProvider;
  understand: (text: string, now: number) => Promise<BookingIntent>;
  now: () => number;
  log?: (message: string, detail?: unknown) => void;
  /** Milestone trace so a delivery can be followed in the Worker logs. */
  info?: (message: string, detail?: unknown) => void;
}

const DAY_MS = 86_400_000;

export const REPLY = {
  notText: "Por ahora solo entiendo mensajes de texto. ¿Para qué día y hora quieres tu cita?",
  help: "Cuéntame para qué día y hora quieres tu cita y te digo qué espacios tengo disponibles.",
  error:
    "Perdona, tuve un problema procesando tu mensaje. ¿Me repites para qué día quieres tu cita?",
  noSlots: "No tengo espacios disponibles en los próximos días. Escríbeme más tarde y lo revisamos.",
  exactTaken:
    "Ese horario ya está ocupado. Estos espacios están disponibles cerca de la hora que pediste:",
  periodEmpty: "No quedan espacios en ese momento. Estos son los espacios disponibles más cercanos:",
  nextAvailable: "Estos son los próximos espacios disponibles:",
  moreAfter: "Estos son otros espacios disponibles:",
  takenAtConfirm:
    "Ese horario se ocupó mientras confirmabas. Estos espacios están disponibles:",
  unknownButton: "No pude reconocer esa opción. ¿Me dices para qué día quieres tu cita?",
  confirm: (label: string) => `Sí, hay espacio el ${label} ¿Confirmas tu cita?`,
  periodAvailable: (day: string) => `Estos espacios están disponibles el ${day}:`,
  booked: (label: string) => `¡Listo! Tu cita quedó confirmada para el ${label} Te esperamos.`,
};

const CONFIRM_BUTTON = "Sí, confirmar";
const MORE_BUTTON = "Ver otras horas";
const PERIOD_ANCHOR_MIN: Record<Period, number> = {
  morning: 10 * 60,
  afternoon: 14 * 60,
  evening: 18 * 60,
  any: 12 * 60,
};

type ButtonAction = "confirm" | "book" | "more";

interface ParsedButton {
  action: ButtonAction;
  key: string;
}

function parseButtonId(id: string): ParsedButton | null {
  const separator = id.indexOf(":");
  if (separator === -1) return null;
  const action = id.slice(0, separator);
  const key = id.slice(separator + 1);
  if (action !== "confirm" && action !== "book" && action !== "more") return null;
  return { action, key };
}

function isBookableSlot(slot: Slot, cfg: SpaConfig): boolean {
  return slotsForDay(slot.date, cfg).some((candidate) => candidate.startMin === slot.startMin);
}

function minuteOf(time: string): number {
  const [hh, mm] = time.split(":").map(Number) as [number, number];
  return hh * 60 + mm;
}

function loadBusy(deps: FlowDeps, cfg: SpaConfig, now: number): Promise<BusyInterval[]> {
  return deps.calendar.busy(new Date(now), new Date(now + cfg.lookaheadDays * DAY_MS));
}

async function sendAlternatives(
  to: string,
  slots: Slot[],
  body: string,
  deps: FlowDeps,
): Promise<void> {
  if (slots.length === 0) {
    await deps.wa.sendText(to, REPLY.noSlots);
    return;
  }
  const buttons: WaButton[] = slots.map((slot) => ({
    id: `book:${slotKey(slot)}`,
    title: formatSlotButton(slot),
  }));
  await deps.wa.sendButtons(to, body, buttons);
}

async function sendConfirmationCta(to: string, slot: Slot, deps: FlowDeps): Promise<void> {
  const key = slotKey(slot);
  await deps.wa.sendButtons(to, REPLY.confirm(formatSlotLabel(slot)), [
    { id: `confirm:${key}`, title: CONFIRM_BUTTON },
    { id: `more:${key}`, title: MORE_BUTTON },
  ]);
}

async function offerForIntent(
  to: string,
  intent: BookingIntent,
  busy: BusyInterval[],
  available: Slot[],
  deps: FlowDeps,
  cfg: SpaConfig,
  now: number,
): Promise<void> {
  const today = localDate(now, cfg.tz);
  const requestedDate = intent.date && intent.date >= today ? intent.date : null;

  if (requestedDate && intent.time) {
    const slot = parseSlotKey(`${requestedDate}T${intent.time}`, cfg.slotMinutes);
    const startsInTime = slot ? slotInstant(slot, cfg.tz).start >= now + cfg.leadMinutes * 60_000 : false;
    if (slot && startsInTime && isBookableSlot(slot, cfg) && isSlotAvailable(slot, busy, cfg)) {
      await sendConfirmationCta(to, slot, deps);
      return;
    }
    const target = localToInstant(requestedDate, minuteOf(intent.time), cfg.tz);
    const nearest = nearestSlots(available, target, cfg.maxAlternatives, cfg.tz);
    await sendAlternatives(to, nearest, REPLY.exactTaken, deps);
    return;
  }

  if (requestedDate) {
    const period: Period = intent.period ?? "any";
    const inPeriod = slotsInPeriod(
      available.filter((slot) => slot.date === requestedDate),
      period,
    );
    if (inPeriod.length > 0) {
      await sendAlternatives(
        to,
        inPeriod.slice(0, cfg.maxAlternatives),
        REPLY.periodAvailable(formatDayLabel(inPeriod[0]!)),
        deps,
      );
      return;
    }
    const anchor = slotsForDay(requestedDate, cfg)[0];
    const dayLabel = anchor ? formatDayLabel(anchor) : requestedDate;
    const target = localToInstant(requestedDate, PERIOD_ANCHOR_MIN[period], cfg.tz);
    const nearest = nearestSlots(available, target, cfg.maxAlternatives, cfg.tz);
    if (nearest.length === 0) {
      await deps.wa.sendText(to, REPLY.noSlots);
      return;
    }
    await sendAlternatives(
      to,
      nearest,
      period === "any"
        ? REPLY.periodEmpty
        : `${REPLY.periodEmpty} (${dayLabel} sin espacios en ese momento)`,
      deps,
    );
    return;
  }

  await sendAlternatives(to, available.slice(0, cfg.maxAlternatives), REPLY.nextAvailable, deps);
}

async function handleText(
  message: InboundMessage,
  text: string,
  deps: FlowDeps,
  cfg: SpaConfig,
  now: number,
): Promise<void> {
  const intent = await deps.understand(text, now);
  deps.info?.("intención", intent);
  if (intent.intent !== "book") {
    await deps.wa.sendText(message.from, intent.reply ?? REPLY.help);
    return;
  }
  const busy = await loadBusy(deps, cfg, now);
  const available = availableSlots(cfg, busy, now);
  deps.info?.("disponibilidad", { bloquesOcupados: busy.length, espaciosLibres: available.length });
  await offerForIntent(message.from, intent, busy, available, deps, cfg, now);
}

async function handleButton(
  message: InboundMessage,
  buttonId: string,
  deps: FlowDeps,
  cfg: SpaConfig,
  now: number,
): Promise<void> {
  const parsed = parseButtonId(buttonId);
  const slot = parsed ? parseSlotKey(parsed.key, cfg.slotMinutes) : null;
  if (!parsed || !slot || !isBookableSlot(slot, cfg)) {
    deps.info?.("botón rechazado", { buttonId });
    await deps.wa.sendText(message.from, REPLY.unknownButton);
    return;
  }
  deps.info?.("botón", { accion: parsed.action, franja: slotKey(slot) });

  const range = slotInstant(slot, cfg.tz);
  const busy = await loadBusy(deps, cfg, now);
  const available = availableSlots(cfg, busy, now);
  const citasEnFranja = bookingsInSlot(slot, busy, cfg);
  deps.info?.("disponibilidad", { franja: slotKey(slot), citasEnFranja, espacios: cfg.spaces });

  if (parsed.action === "more") {
    const after = available.filter((candidate) => slotInstant(candidate, cfg.tz).start > range.start);
    await sendAlternatives(message.from, after.slice(0, cfg.maxAlternatives), REPLY.moreAfter, deps);
    return;
  }

  const stillFree =
    range.start >= now + cfg.leadMinutes * 60_000 && isSlotAvailable(slot, busy, cfg);
  if (!stillFree) {
    deps.info?.("franja ocupada", {
      franja: slotKey(slot),
      accion: parsed.action,
      citasEnFranja,
      espacios: cfg.spaces,
    });
    const nearest = nearestSlots(available, range.start, cfg.maxAlternatives, cfg.tz);
    await sendAlternatives(
      message.from,
      nearest,
      parsed.action === "confirm" ? REPLY.takenAtConfirm : REPLY.exactTaken,
      deps,
    );
    return;
  }

  const created = await deps.calendar.createEvent({
    title: `Cita spa — ${message.from}`,
    description: `Reserva creada desde WhatsApp para ${message.from}.`,
    start: new Date(range.start),
    end: new Date(range.end),
  });
  deps.info?.("reserva creada", { franja: slotKey(slot), evento: created.id });
  await deps.wa.sendText(message.from, REPLY.booked(formatSlotLabel(slot)));
}

/** Wraps the WhatsApp client so every outbound message leaves a trace in the logs. */
function withSendLog(deps: FlowDeps): FlowDeps {
  const wa = deps.wa;
  return {
    ...deps,
    wa: {
      markRead: (messageId) => wa.markRead(messageId),
      sendText: async (to, body) => {
        deps.info?.("envío", { tipo: "texto", to, cuerpo: body });
        await wa.sendText(to, body);
      },
      sendButtons: async (to, body, buttons) => {
        deps.info?.("envío", {
          tipo: "botones",
          to,
          cuerpo: body,
          botones: buttons.map((button) => button.id),
        });
        await wa.sendButtons(to, body, buttons);
      },
    },
  };
}

/** Handles one inbound WhatsApp message end to end. */
export async function handleMessage(
  message: InboundMessage,
  deps: FlowDeps,
  cfg: SpaConfig,
): Promise<void> {
  const now = deps.now();
  const active = withSendLog(deps);
  try {
    await active.wa.markRead(message.messageId).catch((error) => {
      deps.log?.("markRead failed", error);
    });
    if (message.buttonId) {
      await handleButton(message, message.buttonId, active, cfg, now);
      return;
    }
    if (!message.text) {
      await active.wa.sendText(message.from, REPLY.notText);
      return;
    }
    await handleText(message, message.text, active, cfg, now);
  } catch (error) {
    deps.log?.("flow failed", error);
    await active.wa.sendText(message.from, REPLY.error).catch(() => undefined);
  }
}
