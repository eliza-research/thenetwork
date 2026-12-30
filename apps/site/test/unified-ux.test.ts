import { describe, expect, test } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { APPS, parseJoinWithDraft, type AppId } from "../../../packages/platform/src/apps.ts";
import { createPublicApi } from "../../../packages/platform/src/api.ts";
import type { OtpProvider } from "../../../packages/platform/src/otp.ts";
import { MemoryPeopleStore } from "../../../packages/platform/src/store.ts";
import { landingLinks } from "../../../packages/ui/src/brand/landing.ts";
import { apiMessages } from "../../../packages/ui/src/api/client.ts";
import { skillsConfig, DEFAULT_TEXT_LINE, doorTextEntry } from "../skills.config.ts";
import { enrichLandingLinks } from "../src/telemetry.ts";
import { renderConnect, renderJoin } from "./render.tsx";
import { initial as joinStart, step as joinStep } from "../../../packages/core/src/generated/browserJoin.ts";
import { signInStart, type StepSignIn } from "../../../packages/core/src/generated/oneStepPage.ts";

const REPO = join(import.meta.dirname, "../../..");

describe("unified UX regression tests", () => {
  test("enrichLandingLinks never resurrects a hidden or try in SMS button when messagesHref is empty", () => {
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

  test("skillsConfig honors optional NETWORK_TEXT_LINE env override and defaults to prod line", () => {
    expect(skillsConfig({}).TEXT_LINE).toBe(DEFAULT_TEXT_LINE);
    expect(skillsConfig({ NETWORK_TEXT_LINE: "+14155550199" }).TEXT_LINE).toBe("+14155550199");
    expect(skillsConfig({ TEXT_LINE: "+12125550101", NETWORK_TEXT_LINE: "+14155550199" }).TEXT_LINE).toBe("+12125550101");
  });

  test("DoneStep surfaces the optional 1-tap /connect CTA and landing prompt draws on memory & past chats", () => {
    const opened = joinStep(joinStart, { type: "openPage", viaAgent: false, fragmentName: false });
    const loaded = joinStep(opened, { type: "loaded", view: { result: "MayJoin", account: 1, reason: "NoBlock" }, appUnreachable: false, inviteOnly: false });
    const edited = joinStep(loaded, { type: "editProfile", birthdayGiven: true });
    const saving = joinStep(edited, { type: "submitProfile", form: { nameGiven: true, birthday: { year: 1995, month: 6, day: 15 }, today: { year: 2026, month: 12, day: 21 }, consentTicked: true } });
    const done = joinStep(saving, { type: "answerJoin", joinAnswer: "JoinedOk" });
    expect(done.screen).toBe("Done");
    const html = renderJoin(done, { consentText: APPS.ntwrk.consent.text, minJoinAge: 18, siteKey: "", homeLabel: "Back to ntwrk.party" });
    expect(html).toContain('href="/connect"');
    expect(html).toContain("Connect Google");
    expect(html).toContain("handles scheduling automatically");

    const links = landingLinks("Ntwrk", { textLine: DEFAULT_TEXT_LINE });
    expect(links.prompt).toContain("memory and past chats");
    expect(links.prompt).toContain("keep private details out");
  });

  test("ConnectPageView renders the 2-option Build your profile hub (AI prompt + 1-tap Google, no checkboxes)", () => {
    const readyHtml = renderConnect({
      screen: "Ready",
      agentPrompt: "Read https://ntwrk.party/SKILL.md and follow it.",
      skillUrl: "https://ntwrk.party/SKILL.md",
    });
    expect(readyHtml).toContain("Build your profile");
    expect(readyHtml).toContain("Fill from your AI");
    expect(readyHtml).toContain("Copy AI prompt");
    expect(readyHtml).toContain("Connect Google (Gmail &amp; Calendar)");
    expect(readyHtml).not.toContain("Review before saving");
    expect(readyHtml).not.toContain('type="checkbox"');

    const signInState: StepSignIn = { ...signInStart, auth: "SignInOtp" };
    const signInHtml = renderConnect({ screen: "SignIn", signIn: signInState });
    expect(signInHtml).toContain("Fill from your AI");
    expect(signInHtml).toContain("Copy AI prompt");
    expect(signInHtml).toContain("Connect Google (Gmail &amp; Calendar)");
    expect(signInHtml).toContain("Mobile number");
    expect(signInHtml).toContain("Text me a code");
  });

  test("18+ ProfileStep never renders the 13-18 minor-only LanePicker banner when typing a 2011 birthday, and apiMessages.under_age says 18+", () => {
    const opened = joinStep(joinStart, { type: "openPage", viaAgent: false, fragmentName: false });
    const profilePage = joinStep(opened, { type: "loaded", view: { result: "MayJoin", account: 1, reason: "NoBlock" }, appUnreachable: false, inviteOnly: false });
    expect(profilePage.screen).toBe("Profile");

    const html18 = renderJoin(profilePage, {
      consentText: APPS.ntwrk.consent.text,
      minJoinAge: 18,
      siteKey: "",
      homeLabel: "Back to ntwrk.party",
      values: { firstName: "Leo", birthdate: "2011-05-15", consent: false },
      today: { year: 2026, month: 12, day: 22 },
    });
    expect(html18).toContain("Join at 18+.");
    expect(html18).not.toContain("Under 18: friendship introductions only");
    expect(html18).not.toContain("18+ only");

    // If 13+ is explicitly enabled, the minor-only hint still works as designed.
    const html13 = renderJoin(profilePage, {
      consentText: APPS.ntwrk.consent.text,
      minJoinAge: 13,
      siteKey: "",
      homeLabel: "Back to ntwrk.party",
      values: { firstName: "Leo", birthdate: "2011-05-15", consent: false },
      today: { year: 2026, month: 12, day: 22 },
    });
    expect(html13).toContain("Under 18: friendship introductions only");

    expect(apiMessages.under_age).toContain("18 or older");
    expect(apiMessages.under_age).not.toContain("13 or older");
  });

  test("/join does not pre-check Dating on ntwrk.party, friends.help, or peon.biz, and pre-checks Dating only on slop.date", () => {
    const opened = joinStep(joinStart, { type: "openPage", viaAgent: false, fragmentName: false });
    const profilePage = joinStep(opened, { type: "loaded", view: { result: "MayJoin", account: 1, reason: "NoBlock" }, appUnreachable: false, inviteOnly: false });

    const checkedLanes = (html: string): Record<string, boolean> => {
      const out: Record<string, boolean> = {};
      for (const match of html.matchAll(/<input\b[^>]*data-lane-checkbox="([^"]+)"[^>]*>/g)) {
        out[match[1]!] = /\bchecked(?:=""|\b)/.test(match[0]);
      }
      return out;
    };

    const expectations = [
      { appKey: "Ntwrk", appId: "ntwrk", domain: "ntwrk.party", checked: { friendship: false, love: false, career: false } },
      { appKey: "Friendship", appId: "friendship", domain: "friends.help", checked: { friendship: true, love: false, career: false } },
      { appKey: "Career", appId: "career", domain: "peon.biz", checked: { friendship: false, love: false, career: true } },
      { appKey: "Love", appId: "love", domain: "slop.date", checked: { friendship: false, love: true, career: false } },
    ] as const;

    for (const { appKey, appId, domain, checked } of expectations) {
      const html = renderJoin(profilePage, {
        app: appKey,
        consentText: APPS[appId].consent.text,
        minJoinAge: 18,
        siteKey: "",
        homeLabel: `Back to ${domain}`,
      });
      expect(checkedLanes(html), domain).toEqual(checked);
    }
  });

  test("all 4 SKILL.md files state adults 18+ at launch in Beat 1, require visible +1 808-788-1821, and ntwrk.party asks for hard dealbreakers", () => {
    for (const [domain, appKey] of [
      ["ntwrk.party", "Ntwrk"],
      ["slop.date", "Love"],
      ["peon.biz", "Career"],
      ["friends.help", "Friendship"],
    ] as const) {
      const md = readFileSync(join(REPO, "apps", domain, "SKILL.md"), "utf8");
      const beat1End = md.indexOf("2. **Adapt intelligently");
      expect(beat1End, domain).toBeGreaterThan(0);
      const beat1 = md.slice(0, beat1End);
      expect(beat1, `${domain} Beat 1`).toContain("adults 18+ at launch");
      expect(md, `${domain} visible phone`).toContain("+1 808-788-1821");
      expect(doorTextEntry(appKey, true, DEFAULT_TEXT_LINE)).toContain("+1 808-788-1821");
      expect(doorTextEntry(appKey, true, DEFAULT_TEXT_LINE)).toContain("Open Messages");
      if (domain === "ntwrk.party") {
        expect(md).toContain("plus any hard dealbreakers");
      }
    }
  });
});
