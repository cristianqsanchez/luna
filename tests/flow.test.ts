import { describe, expect, it } from "vitest";
import { defaultSpaConfig, type SpaConfig } from "../src/config";
import { REPLY, handleMessage, type FlowDeps } from "../src/flow";
import type { CalendarEventInput, CalendarProvider } from "../src/google/calendar";
import type { BookingIntent } from "../src/llm/intent";
import { IntentParseError } from "../src/llm/intent";
import { slotInstant, type BusyInterval } from "../src/slots";
import type { WaButton, WhatsappClient } from "../src/whatsapp/client";
import type { InboundMessage } from "../src/whatsapp/webhook";

const cfg: SpaConfig = defaultSpaConfig;
// Tuesday 2027-01-05, 09:00 local in Bogota
const NOW = Date.UTC(2027, 0, 5, 14, 0);
const FROM = "573001112233";
const SILENCE = () => undefined;

interface SentText {
  to: string;
  body: string;
}
interface SentButtons {
  to: string;
  body: string;
  buttons: WaButton[];
}

function fakeWa(options: { failRead?: boolean } = {}) {
  const texts: SentText[] = [];
  const buttons: SentButtons[] = [];
  const reads: string[] = [];
  const client: WhatsappClient = {
    sendText: async (to, body) => {
      texts.push({ to, body });
    },
    sendButtons: async (to, body, list) => {
      buttons.push({ to, body, buttons: list });
    },
    markRead: async (messageId) => {
      if (options.failRead) throw new Error("markRead boom");
      reads.push(messageId);
    },
  };
  return { client, texts, buttons, reads };
}

function busyAt(date: string, startMin: number, minutes: number): BusyInterval {
  const start = slotInstant({ date, startMin, endMin: startMin + minutes }, cfg.tz).start;
  return { start, end: start + minutes * 60_000 };
}

function fullSlot(date: string, startMin: number): BusyInterval[] {
  return [0, 1, 2].map(() => busyAt(date, startMin, cfg.slotMinutes));
}

function fakeCalendar(busy: BusyInterval[] = []) {
  const events: CalendarEventInput[] = [];
  const windows: { from: Date; to: Date }[] = [];
  const provider: CalendarProvider = {
    busy: async (from, to) => {
      windows.push({ from, to });
      return busy;
    },
    createEvent: async (event) => {
      events.push(event);
      return { id: `evt-${events.length}` };
    },
  };
  return { provider, events, windows };
}

function deps(overrides: Partial<FlowDeps> = {}, busy: BusyInterval[] = []) {
  const wa = fakeWa();
  const calendar = fakeCalendar(busy);
  const base: FlowDeps = {
    wa: wa.client,
    calendar: calendar.provider,
    understand: async () => intent({}),
    now: () => NOW,
    log: SILENCE,
  };
  return {
    flow: { ...base, ...overrides, wa: overrides.wa ?? wa.client },
    wa,
    calendar,
  };
}

function intent(partial: Partial<BookingIntent>): BookingIntent {
  return {
    intent: "book",
    date: null,
    time: null,
    period: null,
    service: null,
    reply: null,
    ...partial,
  };
}

function textMessage(body: string, id = "wamid.1"): InboundMessage {
  return { from: FROM, messageId: id, type: "text", text: body };
}

function buttonMessage(buttonId: string, id = "wamid.2"): InboundMessage {
  return { from: FROM, messageId: id, type: "interactive", buttonId, buttonTitle: "x" };
}

describe("text flow", () => {
  it("offers three afternoon spaces when the requested day has room", async () => {
    const { flow, wa } = deps({
      understand: async () => intent({ date: "2027-01-06", period: "afternoon" }),
    });
    await handleMessage(textMessage("hola tienes cita para mañana en la tarde"), flow, cfg);

    expect(wa.reads).toEqual(["wamid.1"]);
    expect(wa.texts).toEqual([]);
    expect(wa.buttons).toHaveLength(1);
    expect(wa.buttons[0]!.body).toBe("Estos espacios están disponibles el mié 6 ene:");
    expect(wa.buttons[0]!.buttons).toEqual([
      { id: "book:2027-01-06T12:00", title: "mié 6 · 12:00 p.m." },
      { id: "book:2027-01-06T13:00", title: "mié 6 · 1:00 p.m." },
      { id: "book:2027-01-06T14:00", title: "mié 6 · 2:00 p.m." },
    ]);
  });

  it("sends a confirmation CTA when the exact requested time is free", async () => {
    const { flow, wa, calendar } = deps({
      understand: async () => intent({ date: "2027-01-06", time: "15:00" }),
    });
    await handleMessage(textMessage("tienen cita mañana a las 3 de la tarde"), flow, cfg);

    expect(wa.buttons).toHaveLength(1);
    expect(wa.buttons[0]!.body).toBe(
      "Sí, hay espacio el mié 6 ene, 3:00 p.m. ¿Confirmas tu cita?",
    );
    expect(wa.buttons[0]!.buttons).toEqual([
      { id: "confirm:2027-01-06T15:00", title: "Sí, confirmar" },
      { id: "more:2027-01-06T15:00", title: "Ver otras horas" },
    ]);
    expect(calendar.events).toEqual([]);
  });

  it("offers the nearest spaces when the exact time already has one booking", async () => {
    const { flow, wa, calendar } = deps(
      { understand: async () => intent({ date: "2027-01-06", time: "15:00" }) },
      [busyAt("2027-01-06", 15 * 60, cfg.slotMinutes)],
    );
    await handleMessage(textMessage("mañana a las 3"), flow, cfg);

    expect(calendar.events).toEqual([]);
    expect(wa.buttons).toHaveLength(1);
    expect(wa.buttons[0]!.body).toBe(REPLY.exactTaken);
    expect(wa.buttons[0]!.buttons.map((b) => b.id)).toEqual([
      "book:2027-01-06T14:00",
      "book:2027-01-06T16:00",
      "book:2027-01-06T13:00",
    ]);
  });

  it("offers the three nearest spaces when the exact time is taken", async () => {
    const { flow, wa } = deps(
      { understand: async () => intent({ date: "2027-01-06", time: "15:00" }) },
      fullSlot("2027-01-06", 15 * 60),
    );
    await handleMessage(textMessage("mañana a las 3"), flow, cfg);

    expect(wa.buttons).toHaveLength(1);
    expect(wa.buttons[0]!.body).toBe(REPLY.exactTaken);
    expect(wa.buttons[0]!.buttons.map((b) => b.id)).toEqual([
      "book:2027-01-06T14:00",
      "book:2027-01-06T16:00",
      "book:2027-01-06T13:00",
    ]);
  });

  it("offers the next available spaces when no date was understood", async () => {
    const { flow, wa } = deps({ understand: async () => intent({}) });
    await handleMessage(textMessage("quiero una cita"), flow, cfg);

    expect(wa.buttons[0]!.body).toBe(REPLY.nextAvailable);
    expect(wa.buttons[0]!.buttons.map((b) => b.id)).toEqual([
      "book:2027-01-05T09:00",
      "book:2027-01-05T10:00",
      "book:2027-01-05T11:00",
    ]);
  });

  it("treats a past date as no date", async () => {
    const { flow, wa } = deps({
      understand: async () => intent({ date: "2027-01-04", period: "afternoon" }),
    });
    await handleMessage(textMessage("ayer en la tarde"), flow, cfg);

    expect(wa.buttons[0]!.body).toBe(REPLY.nextAvailable);
    expect(wa.buttons[0]!.buttons.map((b) => b.id)).toEqual([
      "book:2027-01-05T09:00",
      "book:2027-01-05T10:00",
      "book:2027-01-05T11:00",
    ]);
  });

  it("rolls to the nearest free spaces when the requested period is full", async () => {
    const busy = [12, 13, 14, 15, 16].flatMap((h) => fullSlot("2027-01-06", h * 60));
    const { flow, wa } = deps(
      { understand: async () => intent({ date: "2027-01-06", period: "afternoon" }) },
      busy,
    );
    await handleMessage(textMessage("mañana en la tarde"), flow, cfg);

    expect(wa.buttons[0]!.body).toContain(REPLY.periodEmpty);
    expect(wa.buttons[0]!.body).toContain("mié 6 ene");
    expect(wa.buttons[0]!.buttons.map((b) => b.id)).toEqual([
      "book:2027-01-06T11:00",
      "book:2027-01-06T17:00",
      "book:2027-01-06T10:00",
    ]);
  });

  it("answers non-booking intents with the LLM wording and never reads the calendar", async () => {
    const wa = fakeWa();
    const calendar = fakeCalendar();
    const flow: FlowDeps = {
      wa: wa.client,
      calendar: calendar.provider,
      understand: async () => intent({ intent: "info", reply: "Atendemos de 9 a 19." }),
      now: () => NOW,
      log: SILENCE,
    };
    await handleMessage(textMessage("cuanto cuesta el masaje"), flow, cfg);

    expect(wa.texts).toEqual([{ to: FROM, body: "Atendemos de 9 a 19." }]);
    expect(calendar.windows).toEqual([]);
    expect(wa.buttons).toEqual([]);
  });

  it("falls back to asking again when the LLM answer is unusable", async () => {
    const { flow, wa } = deps({
      understand: async () => {
        throw new IntentParseError("La respuesta no es JSON");
      },
    });
    await handleMessage(textMessage("hola"), flow, cfg);

    expect(wa.texts).toEqual([{ to: FROM, body: REPLY.error }]);
    expect(wa.buttons).toEqual([]);
  });

  it("asks for a date when the customer sends something that is not text", async () => {
    const wa = fakeWa();
    const calendar = fakeCalendar();
    const flow: FlowDeps = {
      wa: wa.client,
      calendar: calendar.provider,
      understand: async () => intent({}),
      now: () => NOW,
      log: SILENCE,
    };
    await handleMessage(
      { from: FROM, messageId: "wamid.9", type: "audio", buttonTitle: undefined },
      flow,
      cfg,
    );

    expect(wa.texts).toEqual([{ to: FROM, body: REPLY.notText }]);
    expect(calendar.windows).toEqual([]);
  });

  it("keeps working when marking the message as read fails", async () => {
    const wa = fakeWa({ failRead: true });
    const calendar = fakeCalendar();
    const flow: FlowDeps = {
      wa: wa.client,
      calendar: calendar.provider,
      understand: async () => intent({ intent: "other", reply: null }),
      now: () => NOW,
      log: SILENCE,
    };
    await handleMessage(textMessage("hola"), flow, cfg);
    expect(wa.texts).toEqual([{ to: FROM, body: REPLY.help }]);
  });
});

describe("button flow", () => {
  it("books the slot when the confirmation button is tapped", async () => {
    const { flow, wa, calendar } = deps();
    await handleMessage(buttonMessage("confirm:2027-01-06T15:00"), flow, cfg);

    expect(calendar.events).toHaveLength(1);
    expect(calendar.events[0]).toMatchObject({
      title: `Cita spa — ${FROM}`,
      start: new Date(Date.UTC(2027, 0, 6, 20, 0)),
      end: new Date(Date.UTC(2027, 0, 6, 21, 0)),
    });
    expect(wa.texts).toEqual([
      { to: FROM, body: "¡Listo! Tu cita quedó confirmada para el mié 6 ene, 3:00 p.m. Te esperamos." },
    ]);
    expect(wa.buttons).toEqual([]);
  });

  it("books a slot chosen from the alternatives", async () => {
    const { flow, wa, calendar } = deps();
    await handleMessage(buttonMessage("book:2027-01-05T10:00"), flow, cfg);

    expect(calendar.events[0]?.start).toEqual(new Date(Date.UTC(2027, 0, 5, 15, 0)));
    expect(wa.texts[0]?.body).toContain("mar 5 ene, 10:00 a.m.");
  });

  it("does not double-book: a slot taken meanwhile yields alternatives", async () => {
    const { flow, wa, calendar } = deps({}, fullSlot("2027-01-06", 15 * 60));
    await handleMessage(buttonMessage("confirm:2027-01-06T15:00"), flow, cfg);

    expect(calendar.events).toEqual([]);
    expect(wa.texts).toEqual([]);
    expect(wa.buttons[0]!.body).toBe(REPLY.takenAtConfirm);
    expect(wa.buttons[0]!.buttons.map((b) => b.id)).toEqual([
      "book:2027-01-06T14:00",
      "book:2027-01-06T16:00",
      "book:2027-01-06T13:00",
    ]);
  });

  it("rejects a confirmation when one booking already holds the slot", async () => {
    const info: { message: string; detail?: unknown }[] = [];
    const { flow, wa, calendar } = deps(
      { info: (message, detail) => info.push({ message, detail }) },
      [busyAt("2027-01-06", 15 * 60, cfg.slotMinutes)],
    );
    await handleMessage(buttonMessage("confirm:2027-01-06T15:00"), flow, cfg);

    expect(calendar.events).toEqual([]);
    expect(wa.texts).toEqual([]);
    expect(wa.buttons[0]!.body).toBe(REPLY.takenAtConfirm);
    expect(wa.buttons[0]!.buttons.map((b) => b.id)).toEqual([
      "book:2027-01-06T14:00",
      "book:2027-01-06T16:00",
      "book:2027-01-06T13:00",
    ]);
    expect(info).toContainEqual({
      message: "franja ocupada",
      detail: { franja: "2027-01-06T15:00", accion: "confirm", citasEnFranja: 1, espacios: 1 },
    });
  });

  it("logs button milestones and outbound sends", async () => {
    const info: { message: string; detail?: unknown }[] = [];
    const { flow, calendar } = deps({
      info: (message, detail) => info.push({ message, detail }),
    });
    await handleMessage(buttonMessage("confirm:2027-01-06T15:00"), flow, cfg);

    expect(calendar.events).toHaveLength(1);
    expect(info).toContainEqual({
      message: "botón",
      detail: { accion: "confirm", franja: "2027-01-06T15:00" },
    });
    expect(info).toContainEqual({
      message: "disponibilidad",
      detail: { franja: "2027-01-06T15:00", citasEnFranja: 0, espacios: 1 },
    });
    expect(info).toContainEqual({
      message: "reserva creada",
      detail: { franja: "2027-01-06T15:00", evento: "evt-1" },
    });
    expect(info).toContainEqual({
      message: "envío",
      detail: {
        tipo: "texto",
        to: FROM,
        cuerpo: "¡Listo! Tu cita quedó confirmada para el mié 6 ene, 3:00 p.m. Te esperamos.",
      },
    });
  });

  it("offers the next spaces after the one that was shown", async () => {
    const { flow, wa, calendar } = deps();
    await handleMessage(buttonMessage("more:2027-01-06T15:00"), flow, cfg);

    expect(calendar.events).toEqual([]);
    expect(wa.buttons[0]!.body).toBe(REPLY.moreAfter);
    expect(wa.buttons[0]!.buttons.map((b) => b.id)).toEqual([
      "book:2027-01-06T16:00",
      "book:2027-01-06T17:00",
      "book:2027-01-06T18:00",
    ]);
  });

  it("rejects forged or out-of-hours button ids without touching the calendar", async () => {
    const forged = ["confirm:2027-01-06T22:00", "confirm:garbage", "pay:2027-01-06T15:00", "confirm"];
    for (const id of forged) {
      const { flow, wa, calendar } = deps();
      await handleMessage(buttonMessage(id), flow, cfg);
      expect(calendar.events, id).toEqual([]);
      expect(calendar.windows, id).toEqual([]);
      expect(wa.texts, id).toEqual([{ to: FROM, body: REPLY.unknownButton }]);
    }
  });
});
