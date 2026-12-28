import type { Env } from "../config";

/** WhatsApp reply button (title is capped at 20 characters by Meta). */
export interface WaButton {
  id: string;
  title: string;
}

/** Meta caps interactive button titles at 20 characters and replies at 3 buttons. */
export const MAX_BUTTONS = 3;
export const MAX_BUTTON_TITLE = 20;

export interface WhatsappClient {
  sendText(to: string, body: string): Promise<void>;
  sendButtons(to: string, body: string, buttons: WaButton[]): Promise<void>;
  markRead(messageId: string): Promise<void>;
}

export const DEFAULT_WA_API_VERSION = "v22.0";
const GRAPH_BASE = "https://graph.facebook.com";

export function truncateButtonTitle(title: string): string {
  if (title.length <= MAX_BUTTON_TITLE) return title;
  return `${title.slice(0, MAX_BUTTON_TITLE - 1)}…`;
}

export function buildTextPayload(to: string, body: string): Record<string, unknown> {
  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: "text",
    text: { preview_url: false, body },
  };
}

export function buildButtonsPayload(
  to: string,
  body: string,
  buttons: WaButton[],
): Record<string, unknown> {
  const usable = buttons.slice(0, MAX_BUTTONS);
  if (usable.length === 0) return buildTextPayload(to, body);
  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: body },
      action: {
        buttons: usable.map((button) => ({
          type: "reply",
          reply: { id: button.id, title: truncateButtonTitle(button.title) },
        })),
      },
    },
  };
}

function requireEnv(env: Partial<Env>, key: "WHATSAPP_TOKEN" | "WHATSAPP_PHONE_NUMBER_ID"): string {
  const value = env[key];
  if (!value) throw new Error(`Missing binding ${key}`);
  return value;
}

/** WhatsApp Cloud API client bound to the spa's phone number. */
export function whatsappClient(env: Partial<Env>, fetchImpl: typeof fetch = fetch): WhatsappClient {
  const apiVersion = env.WHATSAPP_API_VERSION?.trim() || DEFAULT_WA_API_VERSION;
  const post = async (payload: Record<string, unknown>): Promise<void> => {
    const token = requireEnv(env, "WHATSAPP_TOKEN");
    const phoneNumberId = requireEnv(env, "WHATSAPP_PHONE_NUMBER_ID");
    const response = await fetchImpl(`${GRAPH_BASE}/${apiVersion}/${phoneNumberId}/messages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`WhatsApp API ${response.status}: ${detail.slice(0, 300)}`);
    }
  };

  return {
    sendText: (to, body) => post(buildTextPayload(to, body)),
    sendButtons: (to, body, buttons) => post(buildButtonsPayload(to, body, buttons)),
    markRead: (messageId) =>
      post({ messaging_product: "whatsapp", status: "read", message_id: messageId }),
  };
}
