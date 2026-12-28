import type { SpaConfig } from "./config";
import { addDays, isIsoDate, localDate, localToInstant, weekdayOfDate } from "./time";

/** A bookable slot in the spa's local wall time. */
export interface Slot {
  /** Local date `YYYY-MM-DD`. */
  date: string;
  /** Minutes from local midnight. */
  startMin: number;
  endMin: number;
}

/** Busy time on the calendar, epoch milliseconds. */
export interface BusyInterval {
  start: number;
  end: number;
}

export type Period = "morning" | "afternoon" | "evening" | "any";

const PERIOD_BOUNDS: Record<Exclude<Period, "any">, [number, number]> = {
  morning: [0, 12 * 60],
  afternoon: [12 * 60, 17 * 60],
  evening: [17 * 60, 24 * 60],
};

const DAY_NAMES = ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"];
const MONTH_NAMES = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** Stable identifier for a slot, `YYYY-MM-DDTHH:mm`. */
export function slotKey(slot: Slot): string {
  return `${slot.date}T${pad2(Math.floor(slot.startMin / 60))}:${pad2(slot.startMin % 60)}`;
}

/** Parses a slot id produced by `slotKey`. */
export function parseSlotKey(key: string, slotMinutes: number): Slot | null {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/.exec(key);
  if (!match) return null;
  const date = match[1]!;
  const startMin = Number(match[2]) * 60 + Number(match[3]);
  if (!isIsoDate(date) || startMin >= 24 * 60) return null;
  return { date, startMin, endMin: startMin + slotMinutes };
}

/** Every slot of one local date inside the opening windows. */
export function slotsForDay(date: string, cfg: SpaConfig): Slot[] {
  const weekday = weekdayOfDate(date);
  const slots: Slot[] = [];
  for (const window of cfg.hours.filter((h) => h.day === weekday)) {
    for (
      let start = window.openMin;
      start + cfg.slotMinutes <= window.closeMin;
      start += cfg.slotMinutes
    ) {
      slots.push({ date, startMin: start, endMin: start + cfg.slotMinutes });
    }
  }
  return slots;
}

/** UTC instant range a slot denotes. */
export function slotInstant(slot: Slot, tz: string): { start: number; end: number } {
  return {
    start: localToInstant(slot.date, slot.startMin, tz),
    end: localToInstant(slot.date, slot.endMin, tz),
  };
}

/** Number of calendar bookings overlapping a slot. */
export function bookingsInSlot(slot: Slot, busy: BusyInterval[], cfg: SpaConfig): number {
  const range = slotInstant(slot, cfg.tz);
  return busy.filter((b) => b.start < range.end && range.start < b.end).length;
}

/** A slot is available while at least one space is free. */
export function isSlotAvailable(slot: Slot, busy: BusyInterval[], cfg: SpaConfig): boolean {
  return bookingsInSlot(slot, busy, cfg) < cfg.spaces;
}

/** Slots from now until the end of the lookahead window, in chronological order. */
export function upcomingSlots(cfg: SpaConfig, now: number, days = cfg.lookaheadDays): Slot[] {
  const firstDate = localDate(now, cfg.tz);
  const earliestStart = now + cfg.leadMinutes * 60_000;
  const slots: Slot[] = [];
  for (let i = 0; i < days; i++) {
    for (const slot of slotsForDay(addDays(firstDate, i), cfg)) {
      if (slotInstant(slot, cfg.tz).start >= earliestStart) slots.push(slot);
    }
  }
  return slots;
}

/** Available slots from now until the end of the lookahead window. */
export function availableSlots(cfg: SpaConfig, busy: BusyInterval[], now: number): Slot[] {
  return upcomingSlots(cfg, now).filter((slot) => isSlotAvailable(slot, busy, cfg));
}

/** Keeps slots whose start falls in the requested part of the day. */
export function slotsInPeriod(slots: Slot[], period: Period): Slot[] {
  if (period === "any") return slots;
  const [from, to] = PERIOD_BOUNDS[period];
  return slots.filter((s) => s.startMin >= from && s.startMin < to);
}

/** Up to `count` slots closest to a target instant (ties go to the earlier slot). */
export function nearestSlots(slots: Slot[], target: number, count: number, tz: string): Slot[] {
  return [...slots]
    .sort((a, b) => {
      const da = Math.abs(slotInstant(a, tz).start - target);
      const db = Math.abs(slotInstant(b, tz).start - target);
      return da - db || slotInstant(a, tz).start - slotInstant(b, tz).start;
    })
    .slice(0, count);
}

/** 12-hour clock used in messages, e.g. `2:00 p.m.`. */
export function formatTime12(startMin: number): string {
  const hour24 = Math.floor(startMin / 60);
  const minutes = pad2(startMin % 60);
  const suffix = hour24 < 12 ? "a.m." : "p.m.";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `${hour12}:${minutes} ${suffix}`;
}

function dateParts(slot: Slot): { dow: string; day: number; month: string } {
  const [, m, d] = slot.date.split("-").map(Number) as [number, number, number];
  return {
    dow: DAY_NAMES[weekdayOfDate(slot.date)]!,
    day: d,
    month: MONTH_NAMES[m - 1]!,
  };
}

/** Full human label, e.g. `lun 5 ene, 2:00 p.m.` */
export function formatSlotLabel(slot: Slot): string {
  const { dow, day, month } = dateParts(slot);
  return `${dow} ${day} ${month}, ${formatTime12(slot.startMin)}`;
}

/** Day-only label, e.g. `lun 5 ene`. */
export function formatDayLabel(slot: Slot): string {
  const { dow, day, month } = dateParts(slot);
  return `${dow} ${day} ${month}`;
}

/** Button-sized label (WhatsApp caps titles at 20 characters), e.g. `lun 5 · 2:00 p.m.` */
export function formatSlotButton(slot: Slot): string {
  const { dow, day } = dateParts(slot);
  return `${dow} ${day} · ${formatTime12(slot.startMin)}`;
}
