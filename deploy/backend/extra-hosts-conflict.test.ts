import { describe, expect, test } from "vitest";
import { loadConfig } from "./backend.ts";

const DEPLOYED = {
  PLATFORM_ENV: "staging",
  DATABASE_URL: "postgres://svc@db.invalid/x",
  MIGRATION_DATABASE_URL: "postgres://owner@db.invalid/x",
  PLATFORM_HASH_KEY: "h".repeat(40),
  LEAK_LABEL_KEY: "l".repeat(40),
  PLATFORM_PROXY_SECRET: "s".repeat(40),
  TURNSTILE_SECRET_KEY: "fake",
  TURNSTILE_SITE_KEY: "fake-site",
  OTP_PROVIDER: "twilio",
  TWILIO_ACCOUNT_SID: "ACfake",
  TWILIO_AUTH_TOKEN: "fake",
  TWILIO_VERIFY_SERVICE_SID: "VAfake",
  SERVICE_TURN_SECRET: "t".repeat(40),
  NETWORK_SERVICE_TOKENS: `admin@*:${"k".repeat(40)}`,
  NETWORK_PUBLIC_EVENTS_DATABASE_URL: "postgres://events@db.invalid/x",
  PLATFORM_SESSION_SECRET: "p".repeat(40),
  PHOTO_STORAGE: "r2",
  CLOUDFLARE_AI_TOKEN: "fake",
  CLOUDFLARE_ACCOUNT_ID: "fake",
  SURPLUS_API_KEY: "fake",
};

describe("BACKEND_EXTRA_HOSTS", () => {
  test("a trailing-dot host is stored under the name lookups use, and conflicts are refused", () => {
    const config = loadConfig({ ...DEPLOYED, BACKEND_EXTRA_HOSTS: "pr-1.example.workers.dev.=slop" });
    expect(config.hostMap["pr-1.example.workers.dev"]).toBe("slop");
    expect(() => loadConfig({ ...DEPLOYED, BACKEND_EXTRA_HOSTS: "slop.date=peon" })).toThrow(/BACKEND_EXTRA_HOSTS/);
    expect(() => loadConfig({ ...DEPLOYED, BACKEND_EXTRA_HOSTS: "pr-1.example.workers.dev=slop,pr-1.example.workers.dev.=peon" })).toThrow(/BACKEND_EXTRA_HOSTS/);
  });

  test("a fresh preview host still maps to its app", () => {
    const config = loadConfig({ ...DEPLOYED, BACKEND_EXTRA_HOSTS: "pr-1.example.workers.dev=slop,pr-2.example.workers.dev=peon" });
    expect(config.hostMap["pr-1.example.workers.dev"]).toBe("slop");
    expect(config.hostMap["pr-2.example.workers.dev"]).toBe("peon");
    expect(config.hostMap["slop.date"]).toBe("slop");
  });
});
