import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildPayload, replay, signBody } from "../scripts/replay-webhook.ts";
import { parseInbound, verifySignature } from "../src/whatsapp/webhook.ts";

const SECRET = "0123456789abcdef0123456789abcdef";
const NOW = 1_800_000_000_000;

/** Runs the CLI asynchronously so this process keeps serving the local endpoint. */
function runCli(
  args: string[],
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["scripts/replay-webhook.ts", ...args]);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

describe("replay payload", () => {
  it("produces a delivery our webhook verifier accepts and parses", async () => {
    const raw = buildPayload({ from: "573001112233", text: "hola", url: "http://x", now: NOW });
    expect(await verifySignature(raw, signBody(raw, SECRET), SECRET)).toBe(true);
    expect(await verifySignature(raw, signBody(raw, "otro"), SECRET)).toBe(false);
    const messages = parseInbound(JSON.parse(raw));
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      from: "573001112233",
      messageId: `wamid.replay.${NOW}`,
      type: "text",
      text: "hola",
    });
  });

  it("produces an interactive button reply when --button is used", async () => {
    const raw = buildPayload({
      from: "573001112233",
      buttonId: "confirm:2027-01-06T15:00",
      buttonTitle: "Sí, confirmar",
      url: "http://x",
      now: NOW,
    });
    const [message] = parseInbound(JSON.parse(raw));
    expect(message?.type).toBe("interactive");
    expect(message?.buttonId).toBe("confirm:2027-01-06T15:00");
    expect(message?.buttonTitle).toBe("Sí, confirmar");
  });
});

describe("replay delivery", () => {
  it("posts the signed body and returns the API answer", async () => {
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    const impl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(url),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: String(init?.body ?? ""),
      });
      return new Response("EVENT_RECEIVED", { status: 200 });
    }) as unknown as typeof fetch;

    const result = await replay({
      from: "573001112233",
      url: "http://localhost:8787/webhook",
      appSecret: SECRET,
      now: NOW,
      fetchImpl: impl,
    });
    expect(result).toEqual({
      ok: true,
      status: 200,
      body: "EVENT_RECEIVED",
      messageId: `wamid.replay.${NOW}`,
    });
    expect(calls[0]?.url).toBe("http://localhost:8787/webhook");
    expect(calls[0]?.headers["x-hub-signature-256"]).toBe(signBody(calls[0]!.body, SECRET));
  });
});

describe("replay CLI", () => {
  it("sends a signed delivery to a live endpoint and fails without --to", async () => {
    const received: { signature: string; body: string }[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        received.push({ signature: String(req.headers["x-hub-signature-256"]), body });
        res.writeHead(200, { "content-type": "text/plain" }).end("EVENT_RECEIVED");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const dir = mkdtempSync(join(tmpdir(), "luna-replay-"));
    try {
      const file = join(dir, "vars.env");
      writeFileSync(file, `WHATSAPP_APP_SECRET=${SECRET}\n`);
      const ok = await runCli([
        "--to",
        "573001112233",
        "--text",
        "hola tienes cita para mañana en la tarde",
        "--url",
        `http://127.0.0.1:${port}/webhook`,
        "--file",
        file,
      ]);
      expect(ok.status, ok.stderr).toBe(0);
      expect(ok.stdout).toContain("-> 200 EVENT_RECEIVED");
      expect(received).toHaveLength(1);
      expect(await verifySignature(received[0]!.body, received[0]!.signature, SECRET)).toBe(true);
      expect(parseInbound(JSON.parse(received[0]!.body))[0]?.text).toBe(
        "hola tienes cita para mañana en la tarde",
      );

      const missing = spawnSync(process.execPath, ["scripts/replay-webhook.ts"], {
        encoding: "utf8",
      });
      expect(missing.status).toBe(2);
      expect(missing.stderr).toContain("--to");
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
