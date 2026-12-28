/**
 * Meta WhatsApp Cloud API webhook: challenge handshake, signature validation
 * and payload parsing.
 */

/** A message we can act on, flattened out of the Meta webhook envelope. */
export interface InboundMessage {
  from: string;
  messageId: string;
  /** Message type reported by Meta (text, interactive, button, audio, ...). */
  type: string;
  text?: string;
  /** Id of the reply button the customer tapped. */
  buttonId?: string;
  buttonTitle?: string;
}

/** Returns the challenge to echo when the GET verification handshake is valid. */
export function verifyChallenge(params: URLSearchParams, verifyToken: string): string | null {
  if (params.get("hub.mode") !== "subscribe") return null;
  if (!verifyToken || params.get("hub.verify_token") !== verifyToken) return null;
  return params.get("hub.challenge");
}

function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Validates `X-Hub-Signature-256` against the raw request body. */
export async function verifySignature(
  rawBody: string,
  header: string | null,
  appSecret: string,
  subtle: SubtleCrypto = crypto.subtle,
): Promise<boolean> {
  if (!appSecret || !header?.startsWith("sha256=")) return false;
  const expected = header.slice("sha256=".length).toLowerCase();
  const encoder = new TextEncoder();
  const key = await subtle.importKey(
    "raw",
    encoder.encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await subtle.sign("HMAC", key, encoder.encode(rawBody));
  return constantTimeEqual(toHex(digest), expected);
}

interface MetaMessage {
  from?: unknown;
  id?: unknown;
  type?: unknown;
  text?: { body?: unknown };
  button?: { payload?: unknown; text?: unknown };
  interactive?: {
    button_reply?: { id?: unknown; title?: unknown };
    list_reply?: { id?: unknown; title?: unknown };
  };
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Extracts the messages of a POST webhook delivery; statuses and noise are skipped. */
export function parseInbound(payload: unknown): InboundMessage[] {
  const entries = (payload as { entry?: unknown })?.entry;
  if (!Array.isArray(entries)) return [];
  const inbound: InboundMessage[] = [];
  for (const entry of entries) {
    const changes = (entry as { changes?: unknown })?.changes;
    if (!Array.isArray(changes)) continue;
    for (const change of changes) {
      const messages = (change as { value?: { messages?: unknown } })?.value?.messages;
      if (!Array.isArray(messages)) continue;
      for (const raw of messages as MetaMessage[]) {
        const from = asString(raw?.from);
        const messageId = asString(raw?.id);
        if (!from || !messageId) continue;
        const type = asString(raw?.type) ?? "unknown";
        const reply = raw.interactive?.button_reply ?? raw.interactive?.list_reply;
        inbound.push({
          from,
          messageId,
          type,
          text: asString(raw.text?.body),
          buttonId: asString(reply?.id) ?? asString(raw.button?.payload),
          buttonTitle: asString(reply?.title) ?? asString(raw.button?.text),
        });
      }
    }
  }
  return inbound;
}
