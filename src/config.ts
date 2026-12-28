/**
 * Runtime bindings and the single place where spa availability is configured.
 */

export interface Env {
  WHATSAPP_TOKEN: string;
  WHATSAPP_PHONE_NUMBER_ID: string;
  WHATSAPP_VERIFY_TOKEN: string;
  WHATSAPP_APP_SECRET: string;
  WHATSAPP_API_VERSION?: string;
  NAN_API_KEY: string;
  NAN_BASE_URL?: string;
  NAN_MODEL?: string;
  GOOGLE_SERVICE_ACCOUNT_EMAIL: string;
  GOOGLE_PRIVATE_KEY: string;
  GOOGLE_CALENDAR_ID: string;
  SPA_TZ?: string;
  SPA_SLOT_MINUTES?: string;
  SPA_SPACES?: string;
}

/** Local opening window, in minutes from midnight, for one weekday. */
export interface OpeningWindow {
  /** 0 = Sunday .. 6 = Saturday (local time in the spa timezone). */
  day: number;
  openMin: number;
  closeMin: number;
}

export interface SpaConfig {
  tz: string;
  slotMinutes: number;
  /** How many bookings may overlap the same slot (rooms / therapists). */
  spaces: number;
  hours: OpeningWindow[];
  /** How many days ahead availability is searched. */
  lookaheadDays: number;
  /** How many alternative slots are offered when the request cannot be met. */
  maxAlternatives: number;
  /** Minimum lead time (minutes) before a slot can be booked. */
  leadMinutes: number;
}

const HOUR = (h: number, m = 0) => h * 60 + m;

export const defaultSpaConfig: SpaConfig = {
  tz: "America/Bogota",
  slotMinutes: 60,
  spaces: 3,
  hours: [
    { day: 1, openMin: HOUR(9), closeMin: HOUR(19) },
    { day: 2, openMin: HOUR(9), closeMin: HOUR(19) },
    { day: 3, openMin: HOUR(9), closeMin: HOUR(19) },
    { day: 4, openMin: HOUR(9), closeMin: HOUR(19) },
    { day: 5, openMin: HOUR(9), closeMin: HOUR(19) },
    { day: 6, openMin: HOUR(9), closeMin: HOUR(19) },
  ],
  lookaheadDays: 14,
  maxAlternatives: 3,
  leadMinutes: 0,
};

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function spaConfigFromEnv(env: Partial<Env>): SpaConfig {
  return {
    ...defaultSpaConfig,
    tz: env.SPA_TZ?.trim() || defaultSpaConfig.tz,
    slotMinutes: positiveInt(env.SPA_SLOT_MINUTES, defaultSpaConfig.slotMinutes),
    spaces: positiveInt(env.SPA_SPACES, defaultSpaConfig.spaces),
  };
}
