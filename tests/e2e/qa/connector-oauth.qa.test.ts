// spec/authorizationPages.md, "Story: See one clear page at each step of connecting my assistant"
// spec/authorizationPages.md, "Story: Prove my phone on this page"
// spec/authorizationPages.md, "Story: Decide what my assistant can do"
// spec/authorizationPages.md, "Story: Understand a page that stops the connection"
// spec/agentPhoneHandoff.md, "Story: Confirm my own phone during signup"
// spec/connectedAssistants.md, "Story: See which assistants can use my account"
// spec/connectedAssistants.md, "Story: Remove an assistant's access"

import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { pkceS256 } from "../../../packages/mcp/src/util.ts";
import { APPS, type AppId } from "../../../packages/platform/src/apps.ts";
import { newPhone, pgAvailable, REDIRECT, rpc, startStack, VERIFIER, webJoin, type Stack } from "../harness.ts";
import {
  attachQaProbes,
  auditPageState,
  COLOR_SCHEMES,
  DESKTOP_VIEWPORT,
  launchQaBrowser,
  MOBILE_VIEWPORT,
  type PlaywrightBrowserLike,
} from "./helpers.ts";

const TIMEOUT_MS = 180_000;

if (!pgAvailable && process.env.REQUIRE_PG === "1") {
  throw new Error("tests/e2e/qa/connector-oauth.qa.test.ts needs Postgres (REQUIRE_PG=1)");
}

describe.skipIf(!pgAvailable)("QA Suite 2: Connector OAuth, phone handoff, consent & revocation (real Chromium + probes)", () => {
  let st: Stack;
  let browser: PlaywrightBrowserLike;

  beforeAll(async () => {
    st = await startStack();
    browser = await launchQaBrowser();
  }, TIMEOUT_MS);

  afterAll(async () => {
    await browser?.close();
    await st?.close();
  }, TIMEOUT_MS);

  async function registerClient(app: AppId, name = "QA Assistant") {
    const res = await st.site(app, "/oauth/register", {
      json: { client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" },
    });
    expect(res.status).toBe(201);
    return (await res.json()) as { client_id: string };
  }

  test("full PKCE OAuth authorization, wrong-code validation, signup handoff, consent approval, token exchange, and MCP tool call", async () => {
    const app: AppId = "career";
    const origin = st.sites[app].origin;
    const phone = newPhone();
    const { client_id } = await registerClient(app, "QA Coding Assistant");
    const resource = `${origin}/mcp`;
    const query = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: REDIRECT,
      code_challenge: pkceS256(VERIFIER),
      code_challenge_method: "S256",
      state: "qa-oauth-state-1",
      resource,
    });

    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT, colorScheme: "light" });
    let capturedRedirect: string | undefined;
    await context.route("**/*", async (route) => {
      const url = route.request().url();
      if (url.startsWith(REDIRECT)) {
        capturedRedirect = url;
        await route.abort();
        return;
      }
      if (new URL(url).origin === origin) {
        await route.continue();
      } else {
        await route.abort();
      }
    });

    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    await page.clock.setFixedTime(new Date(st.clock.now()));
    // Expect 400 on intentionally bad phone/code validation submissions.
    const probes = attachQaProbes(page, {
      ignoreUrlPatterns: ["/oauth/authorize/phone", "/oauth/authorize/code"],
      ignoreConsolePatterns: ["status of 400"],
    });

    try {
      // 1. Open /oauth/authorize -> phone entry page.
      const res = await page.goto(`${origin}/oauth/authorize?${query}`, { waitUntil: "domcontentloaded" });
      expect(res?.status()).toBe(200);
      await page.getByLabel("Your phone number").waitFor({ state: "visible" });

      const phoneAudit = await auditPageState({
        page,
        probes,
        storyId: 'spec/authorizationPages.md, "Story: Prove my phone on this page"',
        storySlug: "oauth-phone-page-desktop",
        allowClippedText: true,
      });
      expect(phoneAudit.bundle.consoleErrors).toEqual([]);
      expect(phoneAudit.bundle.pageErrors).toEqual([]);
      expect(phoneAudit.bundle.failedRequests).toEqual([]);
      expect(phoneAudit.horizontalOverflows).toEqual([]);

      // 2. Submit invalid phone -> stays on phone page with field error.
      await page.getByLabel("Your phone number").fill("123");
      await page.getByRole("button", { name: "Text me a code", exact: true }).click();
      await page.getByText("Enter a US or Canada phone number.").waitFor({ state: "visible" });

      // 3. Submit valid phone -> moves to OTP code page.
      st.clock.advance(31_000);
      await page.getByLabel("Your phone number").fill(phone);
      await page.getByRole("button", { name: "Text me a code", exact: true }).click();
      await page.getByLabel("Code", { exact: true }).waitFor({ state: "visible" });

      const codeAudit = await auditPageState({
        page,
        probes,
        storyId: 'spec/agentPhoneHandoff.md, "Story: Confirm my own phone during signup"',
        storySlug: "oauth-code-page-desktop",
        allowClippedText: true,
      });
      expect(codeAudit.bundle.consoleErrors).toEqual([]);
      expect(codeAudit.bundle.pageErrors).toEqual([]);
      expect(codeAudit.horizontalOverflows).toEqual([]);

      // 4. Submit wrong OTP code -> stays on code page with field error.
      await page.getByLabel("Code", { exact: true }).fill("000000");
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await page.getByText("That code did not work. Check the newest text and try again.").waitFor({ state: "visible" });

      // 5. Submit real OTP code -> reaches consent page with signup handoff option.
      const realCode = st.otp.last(phone);
      expect(realCode).toBeTruthy();
      await page.getByLabel("Code", { exact: true }).fill(realCode!);
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await page.getByRole("heading", { name: "Allow this assistant?" }).waitFor({ state: "visible" });

      // Complete signup handoff inside the verified browser.
      await page.getByRole("button", { name: "Finish signup", exact: true }).click();
      await page.getByLabel("First name").waitFor({ state: "visible" });
      await page.getByLabel("First name").fill("Jordan");
      await page.getByLabel("Birthday", { exact: true }).fill("1994-07-22");
      await page.getByLabel("Home city").selectOption("nyc");
      await page.getByRole("checkbox", { name: APPS[app].consent.text, exact: true }).click();

      const signupAudit = await auditPageState({
        page,
        probes,
        storyId: 'spec/agentPhoneHandoff.md, "Story: Confirm my own phone during signup"',
        storySlug: "oauth-signup-handoff-desktop",
        allowClippedText: true,
      });
      expect(signupAudit.bundle.consoleErrors).toEqual([]);
      expect(signupAudit.bundle.pageErrors).toEqual([]);
      expect(signupAudit.horizontalOverflows).toEqual([]);

      await page.getByRole("button", { name: "Finish signup", exact: true }).click();
      await page.getByRole("heading", { name: "Allow this assistant?" }).waitFor({ state: "visible" });

      const consentAudit = await auditPageState({
        page,
        probes,
        storyId: 'spec/authorizationPages.md, "Story: Decide what my assistant can do"',
        storySlug: "oauth-consent-page-desktop",
        allowClippedText: true,
      });
      expect(consentAudit.bundle.consoleErrors).toEqual([]);
      expect(consentAudit.bundle.pageErrors).toEqual([]);
      expect(consentAudit.horizontalOverflows).toEqual([]);

      // 6. Approve consent -> captures redirect back to client with authorization code.
      const consentRespPromise = page.waitForResponse(
        (r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/oauth/authorize/consent",
      );
      await page.getByRole("button", { name: "Allow", exact: true }).click();
      const consentResp = await consentRespPromise;
      expect([302, 303]).toContain(consentResp.status());
      const redirectTarget = capturedRedirect ?? consentResp.headers()["location"];
      expect(redirectTarget).toBeTruthy();
      const callbackUrl = new URL(redirectTarget!);
      expect(callbackUrl.searchParams.get("state")).toBe("qa-oauth-state-1");
      const authCode = callbackUrl.searchParams.get("code");
      expect(authCode).toBeTruthy();

      // 7. Exchange auth code for access token and verify live MCP call succeeds.
      const tokenRes = await st.site(app, "/oauth/token", {
        form: {
          grant_type: "authorization_code",
          code: authCode!,
          redirect_uri: REDIRECT,
          client_id,
          code_verifier: VERIFIER,
          resource,
        },
      });
      expect(tokenRes.status).toBe(200);
      const tokenBody = (await tokenRes.json()) as { access_token: string };
      expect(tokenBody.access_token).toBeTruthy();

      const listRes = await rpc(st, app, "/mcp", "tools/list", {}, tokenBody.access_token);
      expect(listRes.res.status).toBe(200);
      expect(Array.isArray(listRes.body?.result?.tools)).toBe(true);

      // 8. Open /oauth/consents in the signed-in browser context -> list & revoke assistant access.
      const consentsPage = await context.newPage();
      consentsPage.setDefaultTimeout(12_000);
      const consentsProbes = attachQaProbes(consentsPage);
      try {
        const consentsRes = await consentsPage.goto(`${origin}/oauth/consents`, { waitUntil: "domcontentloaded" });
        expect(consentsRes?.status()).toBe(200);
        await consentsPage.getByText("QA Coding Assistant").first().waitFor({ state: "visible" });

        const consentsAudit = await auditPageState({
          page: consentsPage,
          probes: consentsProbes,
          storyId: 'spec/connectedAssistants.md, "Story: See which assistants can use my account"',
          storySlug: "oauth-connected-assistants-desktop",
          allowClippedText: true,
        });
        expect(consentsAudit.bundle.consoleErrors).toEqual([]);
        expect(consentsAudit.bundle.pageErrors).toEqual([]);
        expect(consentsAudit.bundle.failedRequests).toEqual([]);
        expect(consentsAudit.horizontalOverflows).toEqual([]);

        // Two-step removal confirmation.
        await consentsPage.getByRole("button", { name: "Remove access", exact: true }).first().click();
        await consentsPage.getByRole("button", { name: "Remove access", exact: true }).first().click();
        await consentsPage.getByText("Access removed.").waitFor({ state: "visible" });
      } finally {
        consentsProbes.detach();
        await consentsPage.close();
      }

      // Verify revoked token is immediately rejected by /mcp.
      const revokedMcp = await rpc(st, app, "/mcp", "tools/list", {}, tokenBody.access_token);
      expect(revokedMcp.res.status).toBe(401);
    } finally {
      probes.detach();
      await context.close();
    }
  }, TIMEOUT_MS);

  test("error/stop pages and mobile dark theme render cleanly with 0 console/page errors and 0 horizontal overflow", async () => {
    const app: AppId = "friendship";
    const origin = st.sites[app].origin;
    const phone = newPhone();
    const joined = await webJoin(st, app, phone, { age: 27, firstName: "Casey" });
    expect(joined.res.status).toBe(200);

    const { client_id } = await registerClient(app, "Mobile QA Helper");

    for (const colorScheme of COLOR_SCHEMES) {
      const context = await browser.newContext({ viewport: MOBILE_VIEWPORT, colorScheme });
      await context.route("**/*", (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      const probes = attachQaProbes(page, {
        ignoreUrlPatterns: ["/oauth/authorize"],
        ignoreConsolePatterns: ["status of 400"],
      });

      try {
        // 1. Invalid client_id renders clean stop page (400) with 0 JS errors and 0 horizontal overflow.
        const badRes = await page.goto(
          `${origin}/oauth/authorize?response_type=code&client_id=unknown_client&redirect_uri=${encodeURIComponent(REDIRECT)}`,
          { waitUntil: "domcontentloaded" },
        );
        expect(badRes?.status()).toBe(400);
        const stopAudit = await auditPageState({
          page,
          probes,
          storyId: 'spec/authorizationPages.md, "Story: Understand a page that stops the connection"',
          storySlug: `oauth-stop-page-mobile-${colorScheme}`,
          allowClippedText: true,
        });
        expect(stopAudit.bundle.consoleErrors).toEqual([]);
        expect(stopAudit.bundle.pageErrors).toEqual([]);
        expect(stopAudit.horizontalOverflows).toEqual([]);
        expect(stopAudit.bundle.ariaSnapshot?.trim().length ?? 0).toBeGreaterThan(20);

        // 2. Valid authorize page on mobile light/dark has 0 horizontal overflow and clean ARIA tree.
        probes.reset();
        const query = new URLSearchParams({
          response_type: "code",
          client_id,
          redirect_uri: REDIRECT,
          code_challenge: pkceS256(VERIFIER),
          code_challenge_method: "S256",
          state: `mobile-${colorScheme}`,
          resource: `${origin}/mcp`,
        });
        const okRes = await page.goto(`${origin}/oauth/authorize?${query}`, { waitUntil: "domcontentloaded" });
        expect(okRes?.status()).toBe(200);
        const mobileAudit = await auditPageState({
          page,
          probes,
          storyId: 'spec/authorizationPages.md, "Story: See one clear page at each step of connecting my assistant"',
          storySlug: `oauth-phone-page-mobile-${colorScheme}`,
          allowClippedText: true,
        });
        expect(mobileAudit.bundle.consoleErrors).toEqual([]);
        expect(mobileAudit.bundle.pageErrors).toEqual([]);
        expect(mobileAudit.horizontalOverflows).toEqual([]);
      } finally {
        probes.detach();
        await context.close();
      }
    }
  }, TIMEOUT_MS);
});
