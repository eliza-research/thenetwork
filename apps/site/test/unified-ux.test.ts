import { describe, expect, test } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { APPS, parseJoinWithDraft, type AppId } from "../../../packages/platform/src/apps.ts";
import { createPublicApi } from "../../../packages/platform/src/api.ts";
import type { OtpProvider } from "../../../packages/platform/src/otp.ts";
import { MemoryPeopleStore } from "../../../packages/platform/src/store.ts";
import { landingLinks } from "../../../packages/ui/src/brand/landing.ts";
import { enrichLandingLinks } from "../src/telemetry.ts";

const REPO = join(import.meta.dirname, "../../..");

describe("unified UX regression tests", () => {
  test("enrichLandingLinks never resurrects a hidden Use in iMessage button when messagesHref is empty", () => {
    const hidden = landingLinks("Ntwrk", { messagesReady: false, textLine: "+18087881821" });
    expect(hidden.messagesHref).toBe("");
    const enrichedHidden = enrichLandingLinks(hidden, { utmSource: "ig", qrBatch: "SOHO-01" });
    expect(enrichedHidden.messagesHref).toBe("");
    expect(enrichedHidden.prompt).toContain("(ref:");

    const visible = landingLinks("Ntwrk", { messagesReady: true, textLine: "+18087881821" });
    expect(visible.messagesHref).toContain("sms:+18087881821?body=");
    const enrichedVisible = enrichLandingLinks(visible, { utmSource: "ig", qrBatch: "SOHO-01" });
    expect(enrichedVisible.messagesHref).toContain("sms:+18087881821?body=");
    expect(decodeURIComponent(enrichedVisible.messagesHref)).toContain("[ref:");
  });

  test("parseJoinWithDraft parses join <door> <draft> cleanly across all 4 doors and ignores bare joins", () => {
    expect(parseJoinWithDraft("join friends")).toBeUndefined();
    expect(parseJoinWithDraft("join friends hi")).toBeUndefined();
    expect(parseJoinWithDraft("join friends Bouldering, specialty coffee, and indie movies in Brooklyn on weeknights.")).toEqual({
      app: "friendship",
      draft: "Bouldering, specialty coffee, and indie movies in Brooklyn on weeknights.",
    });
    expect(parseJoinWithDraft("join slop.date Looking for warm, curious adults in SF who love hiking and dinner parties.")).toEqual({
      app: "love",
      draft: "Looking for warm, curious adults in SF who love hiking and dinner parties.",
    });
    expect(parseJoinWithDraft("join peon Founding Rust/TypeScript engineer looking for remote seed-stage teams.")).toEqual({
      app: "career",
      draft: "Founding Rust/TypeScript engineer looking for remote seed-stage teams.",
    });
    expect(parseJoinWithDraft("join network Interested in running clubs, ceramic studios, and meeting founders in NYC.")).toEqual({
      app: "ntwrk",
      draft: "Interested in running clubs, ceramic studios, and meeting founders in NYC.",
    });
  });

  test("all 4 doors are open and POST /api/join persists pasted chat-drafted about text up to 1200 chars", async () => {
    const otpCodes = new Map<string, string>();
    const otp: OtpProvider = {
      name: "test",
      async send(e164) {
        otpCodes.set(e164, "123456");
        return { code: "123456" };
      },
    };
    const hosts: Record<AppId, string> = {
      ntwrk: "ntwrk.party",
      friendship: "friends.help",
      love: "slop.date",
      career: "peon.biz",
    };

    for (const app of ["ntwrk", "friendship", "love", "career"] as const) {
      expect(APPS[app].joinMode).toBe("open");
      const store = new MemoryPeopleStore();
      const api = createPublicApi({
        store,
        otp,
        env: { PLATFORM_ENV: "dev" },
        hostMap: { [hosts[app]]: app },
        minStartMs: 0,
        minVerifyMs: 0,
        log: () => {},
      });
      const phone = "+12125550191";
      const req = (method: "GET" | "POST", path: string, body?: Record<string, unknown>, cookie?: string) =>
        api.fetch(new Request(`https://${hosts[app]}${path}`, {
          method,
          headers: {
            host: hosts[app],
            ...(method === "POST" ? { "content-type": "application/json", origin: `https://${hosts[app]}` } : {}),
            ...(cookie ? { cookie } : {}),
          },
          ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
        }));

      expect((await req("POST", "/api/auth/otp/start", { phone }))!.status).toBe(200);
      const verifyRes = (await req("POST", "/api/auth/otp/verify", { phone, code: otpCodes.get(phone)! }))!;
      expect(verifyRes.status).toBe(200);
      const sid = verifyRes.headers.getSetCookie()[0]!.split(";")[0]!;

      const draft = `Chat-drafted ${app} profile: `.padEnd(520, "loves hiking, coffee, and live music. ");
      const joinRes = (await req("POST", "/api/join", {
        firstName: "Maya",
        birthdate: "1994-06-15",
        homeCity: "nyc",
        about: draft,
        consent: { sms: true, wording: APPS[app].consent.text },
      }, sid))!;
      expect(joinRes.status, app).toBe(200);

      const person = await api.accounts.personFor(phone);
      expect(person).toBeDefined();
      const membership = await store.getMembership(person!.id, app);
      expect(membership?.profile.about).toBe(draft.trim());
    }
  });

  test("dead solo-plan homepage copy is removed and orphaned tools/owner-import is deleted", () => {
    const authPhone = readFileSync(join(REPO, "packages/ui/src/components/AuthPhoneView.tsx"), "utf8");
    const protoAuth = readFileSync(join(REPO, "prototype/auth.html"), "utf8");
    expect(authPhone).not.toContain("solo plan");
    expect(authPhone).not.toContain("on the homepage");
    expect(protoAuth).not.toContain("on the homepage");
    expect(existsSync(join(REPO, "tools/owner-import"))).toBe(false);
  });
});
