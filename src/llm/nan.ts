/**
 * Minimal OpenAI-compatible chat client for the nan subscription gateway.
 */
import type { Env } from "../config";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatRequestOptions {
  /** Ask the gateway for a JSON object answer. */
  jsonMode?: boolean;
  temperature?: number;
  model?: string;
}

export const DEFAULT_NAN_BASE_URL = "https://api.nan.builders/v1";
export const DEFAULT_NAN_MODEL = "deepseek-v4-flash";

export function nanBaseUrl(env: Partial<Env>): string {
  return (env.NAN_BASE_URL?.trim() || DEFAULT_NAN_BASE_URL).replace(/\/+$/, "");
}

export async function chatCompletion(
  env: Partial<Env>,
  messages: ChatMessage[],
  options: ChatRequestOptions = {},
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const apiKey = env.NAN_API_KEY;
  if (!apiKey) throw new Error("Missing binding NAN_API_KEY");
  const payload = {
    model: options.model ?? (env.NAN_MODEL?.trim() || DEFAULT_NAN_MODEL),
    messages,
    temperature: options.temperature ?? 0,
    ...(options.jsonMode ? { response_format: { type: "json_object" } } : {}),
  };
  const response = await fetchImpl(`${nanBaseUrl(env)}/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`nan API ${response.status}: ${detail.slice(0, 300)}`);
  }
  const data = (await response.json()) as {
    choices?: { message?: { content?: unknown } }[];
  };
  const content = data.choices?.[0]?.message?.content;
  if (typeof content !== "string" || content.trim().length === 0) {
    throw new Error("nan response has no content");
  }
  return content;
}
