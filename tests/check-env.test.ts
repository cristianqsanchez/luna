import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checkFormat, liveChecks, mask, parseEnvFile } from "../scripts/check-env.ts";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const privatePem = privateKey
  .export({ type: "pkcs8", format: "pem" })
  .toString()
  .replace(/\n/g, "\\n");

const goodEnv = {
  WHATSAPP_TOKEN: `EAA${"x".repeat(120)}`,
  WHATSAPP_PHONE_NUMBER_ID: "123456789012345",
  WHATSAPP_VERIFY_TOKEN: "verify-me-123",
  WHATSAPP_APP_SECRET: "0123456789abcdef0123456789abcdef",
  NAN_API_KEY: "sk-test-key",
  GOOGLE_SERVICE_ACCOUNT_EMAIL: "assistant@luna.iam.gserviceaccount.com",
  GOOGLE_PRIVATE_KEY: privatePem,
  GOOGLE_CALENDAR_ID: "spa@group.calendar.google.com",
};

describe("dotenv parsing", () => {
  it("reads keys, ignores comments and strips quotes", () => {
    expect(
      parseEnvFile('# comment\n\nWHATSAPP_TOKEN="EAA123"\nexport NAN_API_KEY=abc\nempty=\nnoequals\n'),
    ).toEqual({ WHATSAPP_TOKEN: "EAA123", NAN_API_KEY: "abc", empty: "" });
  });

  it("masks secrets without revealing them", () => {
    expect(mask("abcdefghijkl")).toBe("abcd… (len 12)");
    expect(mask("abc")).toBe("… (len 3)");
    expect(mask(undefined)).toBe("(vacío)");
  });
});

describe("shape checks", () => {
  it("accepts a complete, well-formed environment", () => {
    const checks = checkFormat(goodEnv);
    expect(checks).toHaveLength(8);
    expect(checks.every((c) => c.status === "ok")).toBe(true);
  });

  it("reports every missing required variable", () => {
    const checks = checkFormat({});
    expect(checks.map((c) => c.status)).toEqual(Array(8).fill("missing"));
    expect(checks.map((c) => c.name)).toEqual(Object.keys(goodEnv));
  });

  it("names what is wrong with each malformed value", () => {
    const checks = checkFormat({
      WHATSAPP_TOKEN: "not-a-meta-token",
      WHATSAPP_PHONE_NUMBER_ID: "+57 300 111 2233",
      WHATSAPP_VERIFY_TOKEN: "has space",
      WHATSAPP_APP_SECRET: "short",
      NAN_API_KEY: "key with space",
      GOOGLE_SERVICE_ACCOUNT_EMAIL: "someone@gmail.com",
      GOOGLE_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\ngarbage\n-----END PRIVATE KEY-----",
      GOOGLE_CALENDAR_ID: "spa calendar",
    });
    const byName = Object.fromEntries(checks.map((c) => [c.name, c]));
    expect(checks.every((c) => c.status === "invalid")).toBe(true);
    expect(byName.WHATSAPP_TOKEN!.detail).toContain("EAA");
    expect(byName.WHATSAPP_PHONE_NUMBER_ID!.detail).toContain("numérico");
    expect(byName.GOOGLE_SERVICE_ACCOUNT_EMAIL!.detail).toContain("client_email");
    expect(byName.GOOGLE_PRIVATE_KEY!.detail).toContain("PKCS#8");
  });

  it("validates the optional spa knobs only when present", () => {
    expect(checkFormat(goodEnv)).toHaveLength(8);
    const checks = checkFormat({ ...goodEnv, SPA_TZ: "Mars/Olympus", SPA_SPACES: "0", SPA_SLOT_MINUTES: "60" });
    const byName = Object.fromEntries(checks.map((c) => [c.name, c]));
    expect(byName.SPA_TZ!.status).toBe("invalid");
    expect(byName.SPA_SPACES!.status).toBe("invalid");
    expect(byName.SPA_SLOT_MINUTES!.status).toBe("ok");
  });
});

describe("live checks", () => {
  function fakeFetch(responses: Record<string, () => Response>) {
    return vi.fn(async (url: RequestInfo | URL) => {
      const key = Object.keys(responses).find((needle) => String(url).includes(needle));
      if (!key) return new Response("unexpected", { status: 404 });
      return responses[key]!();
    }) as unknown as typeof fetch;
  }

  it("confirms WhatsApp, nan and Google when the APIs answer", async () => {
    const results = await liveChecks(
      goodEnv,
      fakeFetch({
        "graph.facebook.com": () =>
          new Response(
            JSON.stringify({ display_phone_number: "+57 300 111 2233", verified_name: "Luna" }),
            { status: 200 },
          ),
        "api.nan.builders": () =>
          new Response(JSON.stringify({ choices: [{ message: { content: "pong" } }] }), { status: 200 }),
        "oauth2.googleapis.com": () =>
          new Response(JSON.stringify({ access_token: "tok" }), { status: 200 }),
        "googleapis.com/calendar": () =>
          new Response(JSON.stringify({ calendars: { "spa@group.calendar.google.com": { busy: [] } } }), {
            status: 200,
          }),
      }),
    );
    expect(results.every((r) => r.ok)).toBe(true);
    expect(results.find((r) => r.name === "WhatsApp")?.detail).toContain("Luna");
    expect(results.find((r) => r.name === "Google Calendar")?.detail).toContain("0 bloques");
  });

  it("reports each broken integration separately", async () => {
    const results = await liveChecks(
      goodEnv,
      fakeFetch({
        "graph.facebook.com": () => new Response("bad token", { status: 401 }),
        "api.nan.builders": () => new Response("no credit", { status: 402 }),
        "oauth2.googleapis.com": () =>
          new Response(JSON.stringify({ access_token: "tok" }), { status: 200 }),
        "googleapis.com/calendar": () =>
          new Response(JSON.stringify({ calendars: {} }), { status: 200 }),
      }),
    );
    const byName = Object.fromEntries(results.map((r) => [r.name, r]));
    expect(byName.WhatsApp!.ok).toBe(false);
    expect(byName.WhatsApp!.detail).toContain("401");
    expect(byName["nan LLM"]!.ok).toBe(false);
    expect(byName["Google Calendar"]!.ok).toBe(false);
    expect(byName["Google Calendar"]!.detail).toContain("no ve ese calendario");
  });
});

describe("CLI", () => {
  it("exits 0 for a complete offline file and 1 when something is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "luna-env-"));
    try {
      const good = join(dir, "good.env");
      writeFileSync(good, Object.entries(goodEnv).map(([k, v]) => `${k}=${v}`).join("\n"));
      const ok = spawnSync(process.execPath, ["scripts/check-env.ts", "--offline", "--file", good], {
        encoding: "utf8",
      });
      expect(ok.status, ok.stderr).toBe(0);
      expect(ok.stdout).toContain("8/8 con forma válida");

      const bad = join(dir, "bad.env");
      writeFileSync(bad, "WHATSAPP_TOKEN=nope\n");
      const failing = spawnSync(process.execPath, ["scripts/check-env.ts", "--offline", "--file", bad], {
        encoding: "utf8",
      });
      expect(failing.status).toBe(1);
      expect(failing.stdout).toContain("FALTA");
      expect(failing.stdout).not.toContain("nope\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
