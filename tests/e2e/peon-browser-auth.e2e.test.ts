// spec/authorizationPages.md, "Story: Prove my phone on this page"
// spec/otpLimits.md, "Story: Prove ownership of my phone"
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { pkceS256 } from "../../packages/mcp/src/util.ts";
import { APPS } from "../../packages/platform/src/apps.ts";
import { newPhone, pgAvailable, REDIRECT, startStack, VERIFIER, webJoin, type Stack } from "./harness.ts";
import { importE2ePlaywright, runBrowserE2e } from "./playwright.ts";

const timeoutMs = 120_000;

interface BrowserRequest {
  url(): string;
  method(): string;
}

interface BrowserResponse {
  url(): string;
  request(): BrowserRequest;
}

describe.skipIf(!pgAvailable || !runBrowserE2e)("Peon built browser authentication through Pages and Postgres", () => {
  let stack: Stack;
  let origin: string;
  const evidence = process.env.PEON_BROWSER_EVIDENCE_DIR;

  beforeAll(async () => {
    stack = await startStack();
    origin = stack.sites.peon.origin;
    if (evidence) mkdirSync(evidence, { recursive: true });
  }, timeoutMs);
  afterAll(async () => { await stack?.close(); }, timeoutMs);

  async function openBrowser() {
    const { chromium } = await importE2ePlaywright();
    const browser = await chromium.launch({ headless: true });
    return browser;
  }

  async function openPage(browser: Awaited<ReturnType<typeof openBrowser>>) {
    const viewport = { width: 900, height: 700 };
    const context = await browser.newContext({
      viewport,
      ...(evidence ? { recordVideo: { dir: evidence, size: viewport } } : {}),
    });
    await context.route("**/*", (route: { request(): BrowserRequest; continue(): Promise<void>; abort(): Promise<void> }) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    return {
      page,
      async close(recording: string) {
        const video = page.video();
        await context.close();
        if (evidence && video) renameSync(await video.path(), join(evidence, `${recording}.webm`));
      },
    };
  }

  const posted = (path: string) => (response: BrowserResponse) =>
    response.request().method() === "POST" && new URL(response.url()).pathname === path;

  test("LT-SITE-07 verifies Peon lane selection and consent and blocks an under-13 profile", async () => {
    const browser = await openBrowser();
    const adultPhone = newPhone();
    const childPhone = newPhone();
    try {
      for (const fixture of [
        { label: "adult", phone: adultPhone, name: "Rae", birthdate: "1996-03-14", screen: "Done", status: 200 },
        { label: "under-13", phone: childPhone, name: "Ari", birthdate: "2014-06-15", screen: "Blocked", status: 400 },
      ]) {
        const { close, page } = await openPage(browser);
        try {
          const initial = await page.goto(`${origin}/join?via=agent#firstName=${fixture.name}`);
          expect(initial?.status()).toBe(200);
          await page.locator('[data-join-step="Phone"]').waitFor();
          expect(page.url()).toBe(`${origin}/join?via=agent`);
          await page.getByLabel("Mobile number").fill(fixture.phone.slice(2));
          const [started] = await Promise.all([
            page.waitForResponse(posted("/api/auth/otp/start")),
            page.getByRole("button", { name: "Text me a code" }).click(),
          ]);
          expect(started.status()).toBe(200);
          await page.locator('[data-join-step="Code"]').waitFor();
          const code = stack.otp.last(fixture.phone);
          if (!code) throw new Error("The local OTP fixture did not issue a code");
          await page.getByLabel("Code").fill(code);
          const [verified] = await Promise.all([
            page.waitForResponse(posted("/api/auth/otp/verify")),
            page.getByRole("button", { name: "Continue", exact: true }).click(),
          ]);
          expect(verified.status()).toBe(200);
          await page.locator('[data-join-step="Profile"]').waitFor();
          expect(await page.getByLabel("First name").inputValue()).toBe(fixture.name);
          expect(await page.getByLabel("Birthday", { exact: true }).inputValue()).toBe("");
          const wording = await page.locator("[data-consent-wording]").getAttribute("data-consent-wording");
          expect(wording).toBe(APPS.peon.consent.text);
          const consentCheckbox = page.locator("[data-consent-checkbox]");
          const friendship = page.locator('[data-lane-checkbox="friendship"]');
          expect(await page.locator('[data-lane-checkbox="business"]').isChecked()).toBe(true);
          expect(await friendship.isChecked()).toBe(false);
          expect(await consentCheckbox.getAttribute("aria-checked")).toBe("false");
          await page.getByLabel("Birthday", { exact: true }).fill(fixture.birthdate);
          if (fixture.screen === "Done") await friendship.check();
          await consentCheckbox.click();
          const [result] = await Promise.all([
            page.waitForResponse(posted("/api/join")),
            page.getByRole("button", { name: "Join", exact: true }).click(),
          ]);
          expect(result.status()).toBe(fixture.status);
          const payload = result.request().postDataJSON();
          const domains = fixture.screen === "Done" ? ["business", "friendship"] : [];
          expect(payload).toMatchObject({
            firstName: fixture.name, birthdate: fixture.birthdate, consent: { sms: true, wording },
            domains: expect.arrayContaining(domains),
          });
          expect(payload.domains).toHaveLength(domains.length);
          await page.locator(`[data-join-step="${fixture.screen}"]`).waitFor();
          if (evidence) await page.screenshot({ path: join(evidence, `peon-join-${fixture.label}.png`) });

          const person = await stack.svc.accounts.personFor(fixture.phone);
          const consent = await stack.svc.people.lastConsent(fixture.phone, "peon");
          if (fixture.screen === "Done") {
            expect(await result.json()).toMatchObject({ ok: true, membership: { firstName: fixture.name } });
            if (!person) throw new Error("Adult browser join did not store a Platform person");
            expect(await stack.svc.people.getMembership(person.id, "peon")).toMatchObject({ firstName: fixture.name, state: "active" });
            const saved = await stack.svc.accounts.memberDomains(person.id, fixture.phone);
            expect(saved.enabledDomains).toEqual(["friendship", "business"]);
            expect(consent.app).toMatchObject({ state: "opted_in", wording: APPS.peon.consent.text });
          } else {
            expect(await result.json()).toMatchObject({ ok: false, error: "under_age" });
            expect(person).toBeUndefined();
            expect(consent).toEqual({});
            const floor = await stack.svc.people.ageFloorRecord(stack.svc.accounts.phoneHash(fixture.phone));
            expect(floor).toMatchObject({
              age: 12, readings: { lower: 20131008, upper: 20141008, youngest: 20141008 },
            });
            expect(floor?.firstExact).not.toBe(true);
            expect((await page.request.get(`${origin}/api/me`)).status()).toBe(401);
          }
        } finally { await close(`peon-join-${fixture.label}`); }
      }
    } finally { await browser.close(); }
  }, timeoutMs);

  test("LT-SITE-04 verifies connector wrong code, resend, rate limit and a different number in the browser", async () => {
    const first = newPhone();
    const second = newPhone();
    const joined = await webJoin(stack, "peon", second, { age: 30 });
    expect(joined.res.status).toBe(200);
    stack.clock.advance(31_000);
    const registration = await stack.site("peon", "/oauth/register", {
      json: { client_name: "Local Peon browser fixture", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" },
    });
    expect(registration.status).toBe(201);
    const { client_id } = await registration.json();
    const query = new URLSearchParams({
      response_type: "code", client_id, redirect_uri: REDIRECT, state: "local-peon-auth-code",
      resource: `${origin}/mcp`, code_challenge: pkceS256(VERIFIER), code_challenge_method: "S256",
    });
    const browser = await openBrowser();
    try {
      const { close, page } = await openPage(browser);
      try {
        const submit = async (path: string, name: string) => {
          const [response] = await Promise.all([
            page.waitForResponse(posted(path)),
            page.getByRole("button", { name, exact: true }).click(),
          ]);
          return response;
        };
        const phone = page.getByLabel("Your phone number");
        const code = page.getByLabel("Code", { exact: true });
        const codeError = async () => {
          await page.locator('input[name="code"][aria-invalid="true"]').waitFor();
          const description = await code.getAttribute("aria-describedby");
          expect(description).toBe("code-error");
          await page.locator("#code-error").waitFor();
        };
        await page.goto(`${origin}/oauth/authorize?${query}`);
        await phone.fill(first);
        const start = await submit("/oauth/authorize/phone", "Text me a code");
        expect(start.status()).toBe(200);
        await code.fill("000000");
        expect(await page.content()).not.toContain(first);
        const wrong = await submit("/oauth/authorize/code", "Continue");
        expect(wrong.status()).toBe(400);
        await codeError();
        if (evidence) await page.screenshot({ path: join(evidence, "peon-oauth-wrong-code.png") });

        stack.clock.advance(31_000);
        const sentBefore = stack.otp.sent.length;
        expect((await submit("/oauth/authorize/resend", "Resend code")).status()).toBe(200);
        await page.getByRole("status").waitFor();
        expect(stack.otp.sent.slice(sentBefore).map(row => row.e164)).toEqual([first]);
        expect((await submit("/oauth/authorize/resend", "Resend code")).status()).toBe(429);
        await codeError();
        expect(stack.otp.sent).toHaveLength(sentBefore + 1);
        expect(await page.content()).not.toContain(first);
        if (evidence) await page.screenshot({ path: join(evidence, "peon-oauth-rate-limit.png") });

        expect((await submit("/oauth/authorize/change-phone", "Use a different number")).status()).toBe(200);
        expect(await phone.inputValue()).toBe("");
        await phone.fill(second);
        expect((await submit("/oauth/authorize/phone", "Text me a code")).status()).toBe(200);
        const secondCode = stack.otp.last(second);
        if (!secondCode) throw new Error("The local OTP fixture did not issue a code for the second phone");
        await code.fill(secondCode);
        expect(await page.content()).not.toContain(second);
        expect((await submit("/oauth/authorize/code", "Continue")).status()).toBe(200);
        await page.getByRole("heading", { name: "Allow this assistant?" }).waitFor();
        if (evidence) await page.screenshot({ path: join(evidence, "peon-oauth-second-number.png") });
      } finally { await close("peon-oauth-code"); }
    } finally { await browser.close(); }
  }, timeoutMs);
});
