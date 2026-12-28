import { describe, expect, it } from "vitest";
import { defaultSpaConfig, type SpaConfig } from "../src/config";
import {
  availableSlots,
  bookingsInSlot,
  formatSlotButton,
  formatSlotLabel,
  isSlotAvailable,
  nearestSlots,
  parseSlotKey,
  slotInstant,
  slotKey,
  slotsForDay,
  slotsInPeriod,
  upcomingSlots,
  type BusyInterval,
  type Slot,
} from "../src/slots";

const cfg: SpaConfig = defaultSpaConfig;
// Tuesday 2027-01-05, 09:00 local in Bogota (14:00 UTC)
const TUESDAY_9AM = Date.UTC(2027, 0, 5, 14, 0);

function busyAt(date: string, startMin: number, minutes: number, tz = cfg.tz): BusyInterval {
  const start = slotInstant({ date, startMin, endMin: startMin + minutes }, tz).start;
  return { start, end: start + minutes * 60_000 };
}

function slotAt(date: string, startMin: number): Slot {
  return { date, startMin, endMin: startMin + cfg.slotMinutes };
}

describe("slot generation", () => {
  it("fills the business window with 60-minute slots", () => {
    const slots = slotsForDay("2027-01-05", cfg);
    expect(slots.map((s) => s.startMin)).toEqual([
      540, 600, 660, 720, 780, 840, 900, 960, 1020, 1080,
    ]);
    expect(slots[0]).toEqual({ date: "2027-01-05", startMin: 540, endMin: 600 });
  });

  it("returns no slots on a closed day", () => {
    expect(slotsForDay("2027-01-03", cfg)).toEqual([]);
  });

  it("round-trips slot ids and rejects malformed ones", () => {
    const slot = slotAt("2027-01-05", 840);
    expect(slotKey(slot)).toBe("2027-01-05T14:00");
    expect(parseSlotKey("2027-01-05T14:00", cfg.slotMinutes)).toEqual(slot);
    expect(parseSlotKey("2027-01-05T25:00", cfg.slotMinutes)).toBeNull();
    expect(parseSlotKey("tomorrow", cfg.slotMinutes)).toBeNull();
  });
});

describe("availability", () => {
  it("counts overlapping bookings and allows up to the configured spaces", () => {
    const roomy: SpaConfig = { ...cfg, spaces: 3 };
    const slot = slotAt("2027-01-05", 600);
    const one: BusyInterval[] = [busyAt("2027-01-05", 600, 60)];
    const two: BusyInterval[] = [...one, busyAt("2027-01-05", 630, 60)];
    const three: BusyInterval[] = [...two, busyAt("2027-01-05", 540, 120)];
    expect(bookingsInSlot(slot, one, roomy)).toBe(1);
    expect(isSlotAvailable(slot, two, roomy)).toBe(true);
    expect(isSlotAvailable(slot, three, roomy)).toBe(false);
  });

  it("blocks a slot after one booking with the default single space", () => {
    const slot = slotAt("2027-01-05", 600);
    const one: BusyInterval[] = [busyAt("2027-01-05", 600, 60)];
    expect(bookingsInSlot(slot, one, cfg)).toBe(1);
    expect(isSlotAvailable(slot, one, cfg)).toBe(false);
  });

  it("ignores bookings that do not overlap the slot", () => {
    const slot = slotAt("2027-01-05", 600);
    const busy: BusyInterval[] = [busyAt("2027-01-05", 720, 60)];
    expect(isSlotAvailable(slot, busy, cfg)).toBe(true);
  });

  it("skips slots that already started", () => {
    const slots = upcomingSlots(cfg, TUESDAY_9AM);
    expect(slotKey(slots[0]!)).toBe("2027-01-05T09:00");
    const later = upcomingSlots(cfg, TUESDAY_9AM + 90 * 60_000);
    expect(slotKey(later[0]!)).toBe("2027-01-05T11:00");
  });

  it("spans weekends and stops at the lookahead window", () => {
    const slots = upcomingSlots(cfg, TUESDAY_9AM, 6);
    expect(new Set(slots.map((s) => s.date))).toEqual(
      new Set(["2027-01-05", "2027-01-06", "2027-01-07", "2027-01-08", "2027-01-09"]),
    );
  });

  it("returns only slots with a free space", () => {
    const busy: BusyInterval[] = [
      busyAt("2027-01-05", 540, 60),
      busyAt("2027-01-05", 540, 60),
      busyAt("2027-01-05", 540, 60),
    ];
    const available = availableSlots(cfg, busy, TUESDAY_9AM);
    expect(slotKey(available[0]!)).toBe("2027-01-05T10:00");
    expect(available.some((s) => s.date === "2027-01-05" && s.startMin === 540)).toBe(false);
  });
});

describe("selection and labels", () => {
  it("keeps slots inside the requested part of the day", () => {
    const day = slotsForDay("2027-01-05", cfg);
    expect(slotsInPeriod(day, "morning").map((s) => s.startMin)).toEqual([540, 600, 660]);
    expect(slotsInPeriod(day, "afternoon").map((s) => s.startMin)).toEqual([720, 780, 840, 900, 960]);
    expect(slotsInPeriod(day, "evening").map((s) => s.startMin)).toEqual([1020, 1080]);
    expect(slotsInPeriod(day, "any")).toHaveLength(10);
  });

  it("orders alternatives by closeness to the desired instant", () => {
    const day = slotsForDay("2027-01-05", cfg);
    const target = slotInstant(slotAt("2027-01-05", 14 * 60), cfg.tz).start;
    const nearest = nearestSlots(
      day.filter((s) => s.startMin !== 840),
      target,
      3,
      cfg.tz,
    );
    expect(nearest.map((s) => s.startMin)).toEqual([780, 900, 720]);
  });

  it("prefers the earlier slot when two are equally close", () => {
    const slots = [slotAt("2027-01-05", 600), slotAt("2027-01-05", 720)];
    const target = slotInstant(slotAt("2027-01-05", 660), cfg.tz).start;
    expect(nearestSlots(slots, target, 1, cfg.tz)[0]!.startMin).toBe(600);
  });

  it("formats Spanish labels and keeps button titles within Meta's limit", () => {
    const slot = slotAt("2027-01-05", 840);
    expect(formatSlotLabel(slot)).toBe("mar 5 ene, 2:00 p.m.");
    expect(formatSlotButton(slot)).toBe("mar 5 · 2:00 p.m.");
    expect(formatSlotButton(slotAt("2027-01-05", 540))).toBe("mar 5 · 9:00 a.m.");
    for (const s of slotsForDay("2027-01-05", cfg)) {
      expect(formatSlotButton(s).length).toBeLessThanOrEqual(20);
    }
  });
});
