// spec/authorizationPages.md, "Story: See one clear page at each step of connecting my assistant"
// spec/authorizationPages.md, "Story: Prove my phone on this page"
// spec/authorizationPages.md, "Story: Decide what my assistant can do"
// spec/authorizationPages.md, "Story: Understand a page that stops the connection"
// spec/memberAge.md, "Story: Track age from a birth date"
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { pkceS256 } from "../../mcp/src/util.ts";
import { APPS, type AppId } from "../../platform/src/apps.ts";
import { newMemberInvitation, storeMemberInvitation } from "../../platform/src/invite-links.ts";
import { newPhone, pgAvailable, REDIRECT, startStack, VERIFIER, webJoin, type Stack } from "./harness.ts";
import { importE2ePlaywright, runBrowserE2e } from "./playwright.ts";

const timeoutMs = 120_000;
const evidence = process.env.CONNECTOR_SIGNUP_BROWSER_EVIDENCE_DIR;
const signupPath = "/oauth/authorize/signup";
const birthdayDisclosure = "If you are under 18, we never match you for dates or for work. Friendship introductions on friends.help and the ntwrk Friend lane are only with people aged 13 to 18 within 2 years of your birthday, and may be paused by staff.";

interface BrowserRequest {
  url(): string;
  method(): string;
  postData(): string | null;
}

interface BrowserResponse {
  url(): string;
  request(): BrowserRequest;
}

if (!pgAvailable && process.env.REQUIRE_PG === "1") {
  throw new Error("packages/test/e2e/browser-connector-signup.e2e.test.ts needs Postgres (REQUIRE_PG=1)");
}

describe.skipIf(!pgAvailable || !runBrowserE2e)("LT-SITE-05 real browser connector signup", () => {
  let stack: Stack;
  let sql: SQL;

  beforeAll(async () => {
    stack = await startStack();
    sql = new SQL({ url: stack.url, max: 1 });
    if (evidence) mkdirSync(evidence, { recursive: true });
  }, timeoutMs);

  afterAll(async () => {
    await sql?.close();
    await stack?.close();
  }, timeoutMs);

  async function openSignup(app: AppId, phone: string, recording: string) {
    const origin = stack.sites[app].origin;
    const registered = await stack.site(app, "/oauth/register", {
      json: { client_name: "Local signup fixture", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" },
    });
    expect(registered.status).toBe(201);
    const { client_id } = await registered.json() as { client_id: string };
    const query = new URLSearchParams({
      response_type: "code", client_id, redirect_uri: REDIRECT, resource: `${origin}/mcp`, state: "local-browser-signup",
      code_challenge: pkceS256(VERIFIER), code_challenge_method: "S256",
    });

    const { chromium } = await importE2ePlaywright();
    const browser = await chromium.launch({ headless: true });
    try {
      const viewport = { width: 900, height: 700 };
      const context = await browser.newContext({ viewport, ...(evidence ? { recordVideo: { dir: evidence, size: viewport } } : {}) });
      await context.route("**/*", (route: { request(): BrowserRequest; continue(): Promise<void>; abort(): Promise<void> }) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const page = await context.newPage();
      page.setDefaultTimeout(8_000);
      await page.clock.setFixedTime(new Date(stack.clock.now()));
      let joins = 0;
      page.on("request", (req: BrowserRequest) => {
        if (req.method() === "POST" && new URL(req.url()).pathname === signupPath &&
            new URLSearchParams(req.postData() ?? "").get("decision") === "join") joins++;
      });
      const clickAndWait = async (name: string, path: string) => {
        const response = page.waitForResponse((res: BrowserResponse) =>
          res.request().method() === "POST" && new URL(res.url()).pathname === path);
        await page.getByRole("button", { name, exact: true }).click();
        return response;
      };
      const first = await page.goto(`${origin}/oauth/authorize?${query}`);
      expect(first?.status()).toBe(200);
      await page.getByLabel("Your phone number").fill(phone);
      expect((await clickAndWait("Text me a code", "/oauth/authorize/phone")).status()).toBe(200);
      const code = stack.otp.last(phone);
      if (!code) throw new Error("The OTP fixture did not issue a code");
      await page.getByLabel("Code", { exact: true }).fill(code);
      expect((await clickAndWait("Continue", "/oauth/authorize/code")).status()).toBe(200);
      await page.getByRole("heading", { name: app === "ntwrk" ? "Your phone is verified" : "Allow this assistant?" }).waitFor();
      if (app === "ntwrk") {
        expect(await page.getByText("Assistant access only", { exact: true }).isVisible()).toBe(true);
        expect(await page.getByRole("button", { name: "Allow", exact: true }).isVisible()).toBe(true);
        expect(await sql`select id from oauth.grants`).toEqual([]);
      }
      expect((await clickAndWait("Finish signup", signupPath)).status()).toBe(200);
      const birthday = page.getByLabel("Birthday", { exact: true });
      await birthday.waitFor();
      expect(await birthday.inputValue()).toBe("");
      expect(await birthday.getAttribute("type")).toBe("date");
      expect(await page.locator("#signup-birthdate-description").textContent()).toBe(birthdayDisclosure);
      const consent = page.getByRole("checkbox", { name: APPS[app].consent.text, exact: true });
      expect(await consent.isChecked()).toBe(false);
      return {
        page, birthday, consent,
        get joins() { return joins; },
        async details(name: string, date: string) {
          await page.getByLabel("First name").fill(name);
          await birthday.fill(date);
          await page.getByLabel("Home city").selectOption("nyc");
        },
        submit: () => clickAndWait("Finish signup", signupPath),
        async screen(name: string) { if (evidence) await page.screenshot({ path: join(evidence, `${name}.png`), fullPage: true }); },
        async close() {
          const video = page.video();
          try {
            await context.close();
            if (evidence && video) renameSync(await video.path(), join(evidence, `${recording}.webm`));
          } finally { await browser.close(); }
        },
      };
    } catch (error) {
      await browser.close();
      throw error;
    }
  }

  async function checkAccepted(app: AppId, phone: string, name: string) {
    const owner = await stack.svc.accounts.personFor(phone);
    if (!owner) throw new Error("Signup did not save an app owner");
    const member = await stack.svc.people.getMembership(owner.id, app);
    expect(member).toMatchObject({ firstName: name, state: expect.stringMatching(/^(active|onboarding)$/) });
    const consent = await stack.svc.people.lastConsent(phone, app);
    expect(consent.app).toMatchObject({ state: "opted_in", wording: APPS[app].consent.text, wordingVersion: APPS[app].consent.version });
    expect(await sql`select id from oauth.grants`).toEqual([]);
    if (!member) throw new Error("Signup did not save an app membership");
    return member;
  }

  test("Friendship verifies the birthday and unchecked consent before confirmed browser signup", async () => {
    const phone = newPhone();
    const flow = await openSignup("friendship", phone, "friendship-connector-signup");
    const { page, birthday, consent } = flow;
    try {
      const friendship = page.getByRole("checkbox", { name: /^Friends/ });
      const love = page.getByRole("checkbox", { name: /^Dating/ });
      const work = page.getByRole("checkbox", { name: /^Work/ });
      expect(await friendship.isChecked()).toBe(true);
      expect(await love.isChecked()).toBe(false);
      expect(await work.isChecked()).toBe(false);
      await flow.details("Kai", "");
      await consent.check();
      await page.getByRole("button", { name: "Finish signup", exact: true }).click();
      expect(await birthday.evaluate((field: HTMLInputElement) => field.validity.valueMissing)).toBe(true);
      expect(flow.joins).toBe(0);

      await flow.details("Kai", "2011-01-15");
      expect(await friendship.isEnabled()).toBe(true);
      expect(await love.isDisabled()).toBe(true);
      expect(await work.isDisabled()).toBe(true);
      await page.getByText(/^Under 18: friendship introductions only/).waitFor();
      await consent.uncheck();
      await page.getByRole("button", { name: "Finish signup", exact: true }).click();
      expect(await consent.evaluate((field: HTMLInputElement) => field.validity.valueMissing)).toBe(true);
      expect(flow.joins).toBe(0);
      expect(await stack.svc.accounts.personFor(phone)).toBeUndefined();
      expect(await stack.svc.people.lastConsent(phone, "friendship")).toEqual({});

      for (const date of ["2999-01-01", "1900-01-01"]) {
        await flow.details("Kai", date);
        await consent.check();
        expect((await flow.submit()).status()).toBe(400);
        await page.locator('#signup-birthdate[aria-invalid="true"]').waitFor();
        const fieldHelp = await birthday.getAttribute("aria-describedby");
        expect(fieldHelp?.split(" ")).toContain("signup-birthdate-error");
        expect(await birthday.inputValue()).toBe("");
        expect(await stack.svc.accounts.personFor(phone)).toBeUndefined();
      }
      await flow.screen("friendship-birthday-refused");
      await flow.details("Kai", "2011-01-15");
      await consent.check();
      expect((await flow.submit()).status()).toBe(200);
      await page.getByRole("heading", { name: "Allow this assistant?" }).waitFor();
      await page.getByText("Signup confirmed.", { exact: true }).waitFor();
      expect(await page.content()).not.toContain("2011-01-15");
      const member = await checkAccepted("friendship", phone, "Kai");
      expect(await stack.svc.accounts.memberDomains(member.personId, phone)).toEqual({
        enabledDomains: ["friendship"], availableDomains: ["friendship"],
      });
      await flow.screen("friendship-signup-confirmed");
    } finally { await flow.close(); }
  }, timeoutMs);

  test("Friendship browser refusal retains a coarse age floor for a verified under-13 number", async () => {
    const phone = newPhone();
    const flow = await openSignup("friendship", phone, "friendship-connector-under-13");
    const { birthday, page, consent } = flow;
    try {
      await flow.details("Ari", "2014-06-15");
      await consent.check();
      expect((await flow.submit()).status()).toBe(400);
      await page.locator('#signup-birthdate[aria-invalid="true"]').waitFor();
      expect(await birthday.inputValue()).toBe("");
      expect(await page.content()).not.toContain("2014-06-15");
      expect(await stack.svc.accounts.personFor(phone)).toBeUndefined();
      expect(await stack.svc.people.lastConsent(phone, "friendship")).toEqual({});
      const floor = await stack.svc.people.ageFloorRecord(stack.svc.accounts.phoneHash(phone));
      expect(floor).toMatchObject({
        age: 12, readings: { lower: 20131008, upper: 20141008, youngest: 20141008 },
      });
      expect(floor?.firstExact).not.toBe(true);
      expect(await sql`select id from oauth.grants`).toEqual([]);
      await flow.screen("friendship-signup-under-13");
    } finally { await flow.close(); }
  }, timeoutMs);

  test("a new Network member can keep plans solo and grant no matching categories", async () => {
    const phone = newPhone();
    expect((await stack.staff("/apps/ntwrk/invite", { phone })).status).toBe(200);
    const flow = await openSignup("ntwrk", phone, "network-solo-signup");
    try {
      await flow.details("Kim", "1995-04-08");
      const boxes = flow.page.locator("input[data-lane-checkbox]");
      expect(await boxes.count()).toBe(3);
      expect(await flow.page.locator("input[data-lane-checkbox]:checked").count()).toBe(0);
      await flow.consent.check();
      expect((await flow.submit()).status()).toBe(200);
      await flow.page.getByText("Signup confirmed.", { exact: true }).waitFor();
      const member = await checkAccepted("ntwrk", phone, "Kim");
      expect((await stack.svc.accounts.memberDomains(member.personId, phone)).enabledDomains).toEqual([]);
      expect(await sql`select app_id, participation_state from network.members where person_id=${member.personId}`)
        .toEqual([{ app_id:"ntwrk", participation_state:"paused" }]);
      expect(await sql`select app_id from platform.consent_events where e164=${phone} and app_id <> 'ntwrk'`).toEqual([]);
    } finally { await flow.close(); }
  }, timeoutMs);

  test("Network requires an invitation and redeems a current member link through the browser", async () => {
    const inviterPhone = newPhone();
    expect((await stack.staff("/apps/ntwrk/invite", { phone: inviterPhone })).status).toBe(200);
    expect((await webJoin(stack, "ntwrk", inviterPhone, { age: 34, homeCity: "nyc" })).res.status).toBe(200);
    const inviterPerson = await stack.svc.accounts.personFor(inviterPhone);
    if (!inviterPerson) throw new Error("The fixture inviter did not join");
    const inviter = await stack.svc.people.getMembership(inviterPerson.id, "ntwrk");
    if (!inviter) throw new Error("The fixture inviter has no membership");
    const hashKey = "dev-only-platform-hash-key";
    const current = newMemberInvitation(hashKey, "ntwrk");
    const unknown = newMemberInvitation(hashKey, "ntwrk");
    await storeMemberInvitation(sql, "ntwrk", { tokenHash: current.tokenHash, inviterMemberId: inviter.memberId }, "friend", stack.clock.now());

    const phone = newPhone();
    const flow = await openSignup("ntwrk", phone, "network-connector-invitation");
    const { page, consent } = flow;
    try {
      const invitation = page.getByLabel("Invitation link", { exact: true });
      const friendship = page.getByRole("checkbox", { name: /^Friends/ });
      const love = page.getByRole("checkbox", { name: /^Dating/ });
      const work = page.getByRole("checkbox", { name: /^Work/ });
      await flow.details("Maya", "1997-01-15");
      expect(await friendship.isChecked()).toBe(false);
      expect(await love.isChecked()).toBe(false);
      expect(await work.isChecked()).toBe(false);
      await friendship.check();
      await consent.check();
      await page.getByRole("button", { name: "Finish signup", exact: true }).click();
      expect(await invitation.evaluate((field: HTMLInputElement) => field.validity.valueMissing)).toBe(true);
      expect(flow.joins).toBe(0);
      expect(await stack.svc.accounts.personFor(phone)).toBeUndefined();

      await invitation.fill(`https://ntwrk.party/SKILL.md#invite=${unknown.token}`);
      expect((await flow.submit()).status()).toBe(400);
      expect(await page.locator("h1").innerText()).toBe("Join The Network");
      await page.locator("#signup-error").waitFor();
      expect(await page.locator("#signup-error").textContent()).toBe("Enter a current invitation for this app.");
      expect(await stack.svc.accounts.personFor(phone)).toBeUndefined();
      expect(await stack.svc.people.lastConsent(phone, "ntwrk")).toEqual({});
      expect(await sql`select redeemed_at from platform.member_invitations where token_hash = ${current.tokenHash}`)
        .toEqual([{ redeemed_at: null }]);
      await flow.screen("network-invitation-refused");

      await flow.details("Maya", "1997-01-15");
      await consent.check();
      expect(await friendship.isChecked()).toBe(true);
      expect(await love.isChecked()).toBe(false);
      expect(await work.isChecked()).toBe(false);
      await work.check();
      await invitation.fill(`https://ntwrk.party/SKILL.md#invite=${current.token}`);
      expect((await flow.submit()).status()).toBe(200);
      await page.getByRole("heading", { name: "Allow this assistant?" }).waitFor();
      await page.getByText("Signup confirmed.", { exact: true }).waitFor();
      const member = await checkAccepted("ntwrk", phone, "Maya");
      expect((await stack.svc.accounts.memberDomains(member.personId, phone)).enabledDomains.sort()).toEqual(["career", "friendship"]);
      expect(await sql`select redeemed_member_id from platform.member_invitations where token_hash = ${current.tokenHash}`)
        .toEqual([{ redeemed_member_id: member.memberId }]);
      await flow.screen("network-signup-confirmed");
    } finally { await flow.close(); }
  }, timeoutMs);
});
