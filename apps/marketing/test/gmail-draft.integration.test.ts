import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { serveHttp } from "../../../packages/core/src/runtime/http.ts";
import {
  createMockGmailClient,
  startMockServices,
  type MockGmailClient,
  type MockServicesServer,
} from "../../../packages/mock-services/src/index.ts";
import { createApolloEnrichmentAdapter } from "../src/adapters/apollo.ts";
import {
  classifyPolledGmailMessage,
  createPlaywrightGmailDriver,
  GmailLocalAdapter,
  gmailWarmupDailyCap,
  isPlaywrightAvailable,
  stripQuotedEmailText,
} from "../src/adapters/gmail-draft.ts";
import { createPaidAdapterRegistry, spendAuthFromCampaign } from "../src/adapters/paid.ts";
import { MarketingComplianceRuntime } from "../src/compliance-runtime.ts";
import { keyedContactHash } from "../src/policy.ts";
import { MemoryMarketingStore } from "../src/store.ts";

const draft = {
  account: "sender@example.test",
  to: "reader@example.test",
  subject: "Venue walkthrough",
  text: "Confirmed for Thursday.\r\nPlease bring your café plans.",
};

async function invoke(script: string, input: string, args: string[], extraEnv: Record<string, string | undefined> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "ntwrk-gmail-test-"));
  try {
    await writeFile(join(dir, "uvx"), `#!/usr/bin/env node\nif (process.argv.at(-1) !== "--reload") {\n${script}\n}\n`, { mode: 0o700 });
    const child = spawn(process.execPath, ["--import", "tsx", "apps/marketing/src/cli.ts", "gmail-draft", ...args], {
      env: {
        ...process.env,
        HOME: dir,
        TMPDIR: dir,
        PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
        BU_CDP_WS: "wss://untrusted.example.test",
        BROWSER_USE_API_KEY: "browser-secret-fixture",
        SURPLUS_API_KEY: "provider-secret-fixture",
        ...extraEnv,
      },
      stdio: "pipe",
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    const [status, stdout, stderr] = await Promise.all([
      once(child, "close").then(([code]: unknown[]) => (typeof code === "number" ? code : null)),
      text(child.stdout),
      text(child.stderr),
    ]);
    return { status, stdout, stderr };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("Gmail browser draft command", () => {
  const unopened = "process.stdout.write('NTWRK_GMAIL_DRAFT open_for_review\\n');";
  test("requires an expected recipient before contacting Browser Use", async () => {
    const result = await invoke(unopened, JSON.stringify(draft), ["--json"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("--expected-email");
  });

  test("rejects recipient lists and malformed input before contacting Browser Use", async () => {
    const result = await invoke(unopened, JSON.stringify({ ...draft, to: "reader@example.test,bcc@example.test" }), ["--expected-email"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("one recipient");
  });

  test("blocks LeakGuard violations on CLI before contacting Browser Use", async () => {
    const result = await invoke(
      unopened,
      JSON.stringify({ ...draft, text: "Call personal cell +1 212-555-0199 right now." }),
      ["--expected-email"],
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("LeakGuard");
  });

  test("passes one draft on stdin and reports the browser handoff without message data", async () => {
    const payload = `
const { readFileSync } = require("node:fs");
const a = require("node:assert/strict");
a.deepEqual(process.argv.slice(2), ["--from", "browser-use==1.0.9", "python", "-"]);
a.equal(process.env.BU_CDP_WS, undefined);
a.equal(process.env.BROWSER_USE_API_KEY, undefined);
a.equal(process.env.SURPLUS_API_KEY, undefined);
a.equal(process.env.BH_RECORD, "0");
a.ok(process.env.BH_HOME);
a.equal(require("node:fs").readdirSync(process.env.BH_HOME).length, 0);
const source = readFileSync(0, "utf8");
const encoded = /^draft_b64 = "([A-Za-z0-9+/=]+)"/.exec(source)[1];
a.deepEqual(JSON.parse(Buffer.from(encoded, "base64")), ${JSON.stringify({ ...draft, text: draft.text.replace(/\r\n/g, "\n") })});
process.stdout.write("NTWRK_GMAIL_DRAFT open_for_review\\n");
`;
    const result = await invoke(payload, JSON.stringify(draft), ["--expected-email", "--json"]);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, status: "open_for_review" });
    expect(result.stderr).toBe("");
  });

  test("surfaces a wrong account without printing Browser Use output", async () => {
    const result = await invoke(
      'process.stderr.write("private-browser-output"); process.stdout.write("NTWRK_GMAIL_DRAFT account_mismatch\\n");',
      JSON.stringify(draft),
      ["--expected-email"],
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("requested account");
    expect(result.stderr).not.toContain("private-browser-output");
  });
});

describe.skipIf(!isPlaywrightAvailable())("Local-Device Gmail (gmail_local) real Playwright Mock Gmail E2E", () => {
  let mockServices: MockServicesServer;
  let mock: MockGmailClient;
  let tmpDir: string;
  let attachmentPath: string;

  beforeAll(async () => {
    mockServices = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 7 });
    mock = createMockGmailClient(mockServices);
    await mock.configure({
      accountsBySlot: { "0": "personal@example.test", "1": "operator@example.test" },
      googleOneSlots: ["1"],
      clearSent: true,
      clearRows: true,
    });
    tmpDir = await mkdtemp(join(tmpdir(), "ntwrk-gmail-e2e-"));
    attachmentPath = join(tmpDir, "venue-brief.txt");
    await writeFile(attachmentPath, "SoHo venue walkthrough brief for Thursday.");
  });

  afterAll(async () => {
    await mockServices.stop(true);
    await rm(tmpDir, { recursive: true, force: true });
  });

  test.each(["captcha", "session_expired", "account_mismatch"] as const)(
    "spec/marketingPolicy.md, Story: Send and review local-device Gmail outreach safely — %s blocks delivery",
    async (fault) => {
      const wrongAccount = fault === "account_mismatch";
      await mock.configure({ fault: wrongAccount ? fault : "none", clearSent: true });
      let sends = 0;
      const mailbox = await serveHttp({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (request) => {
          if (new URL(request.url).pathname === "/gmail/api/mock-sent") {
            sends++;
            await mock.setFault(fault);
          }
          return mockServices.fetch(request);
        },
      });
      try {
        const driver = createPlaywrightGmailDriver({ headless: true, env: {} });
        const result = await driver.run({
          action: "send",
          account: "operator@example.test",
          accountIndex: 1,
          baseUrl: `${mailbox.url.origin}/gmail`,
          to: "fixture@example.test",
          subject: "Delivery check",
          text: "Local fixture.",
        });
        expect(sends).toBe(wrongAccount ? 0 : 1);
        expect(result.status).toBe(wrongAccount ? "account_mismatch" : "needs_takeover");
        if (!wrongAccount) {
          expect(result.reason).toBe(fault === "captcha" ? "captcha_or_2fa_challenge_detected" : "session_expired");
        }
        expect(result.threadId).toBeFalsy();
        expect((await mock.state()).sent).toEqual([]);
      } finally {
        await mock.setFault("none");
        await mailbox.stop(true);
      }
    },
    30_000,
  );

  test("probes multi-account slot, opens signature-safe draft with attachment, and sends with Message sent toast + thread ID without RESEND_API_KEY", async () => {
    await mock.setFault("none");
    const clock = new SimClock(Date.parse("2026-11-29T18:00:00Z"));
    const store = new MemoryMarketingStore({ clock });
    const env: Record<string, string | undefined> = {
      MARKETING_ENV: "dev",
      MARKETING_MOCK_BASE_URL: mockServices.url,
      MARKETING_GMAIL_ACCOUNT: "operator@example.test",
      MARKETING_GMAIL_BASE_URL: mock.baseUrl,
      HOME: tmpDir,
      MARKETING_GMAIL_SEND_ENABLED: "1",
      MARKETING_LIVE_SEND: "1",
      MARKETING_LIVE_BILLING: "0",
      RESEND_API_KEY: undefined,
      LIVE_TEST_CONFIRM_LIVE_SEND: "ALLOWLIST_ONLY",
      LIVE_TEST_ALLOWLIST_EMAILS: "elena@heliossystems.io",
    };
    const compliance = new MarketingComplianceRuntime({ env, clock });
    const adapter = new GmailLocalAdapter({
      env,
      clock,
      store,
      compliance,
      accountIndex: 1,
      driver: createPlaywrightGmailDriver({ headless: true, env }),
    });

    const status = await adapter.getStatus({ probeBrowser: true });
    expect(status.ok).toBe(true);
    expect(status.cdpConnected).toBe(true);
    expect(status.account).toBe("operator@example.test");
    expect(status.dailyCap).toBe(5);
    expect(status.remainingToday).toBe(5);

    const draftRes = await adapter.openDraft({
      to: "elena@heliossystems.io",
      subject: "SoHo operator table Thursday",
      text: "Hi Elena, read your distributed systems benchmark and wanted to invite you to a quiet 6-seat dinner.",
      attachments: [attachmentPath],
      isCommercial: true,
      campaignId: "camp-nyc",
    });
    expect(draftRes, draftRes.reason).toMatchObject({ ok: true, mode: "draft", status: "open_for_review" });

    const blockedAllow = await adapter.send({
      to: "stranger@other.io",
      subject: "Hello stranger",
      text: "Hi there, quick note about Thursday.",
      isCommercial: true,
    });
    expect(blockedAllow.ok).toBe(false);
    expect(blockedAllow.mode).toBe("blocked_policy");
    expect(blockedAllow.reason).toContain("live_allowlist_blocked");

    const paidRegistry = createPaidAdapterRegistry({ env, clock, compliance, gmailLocal: adapter });
    const emailStatus = paidRegistry.get("email").getStatus(env);
    expect(emailStatus.activeProvider).toBe("gmail_local");
    expect(emailStatus.readiness).toBe("ready");

    const campaign = await store.createCampaign({
      id: "camp-gmail-primary",
      slug: "camp-gmail-primary",
      name: "NYC Gmail Primary",
      appId: "ntwrk",
      billingArmed: false,
      status: "active",
    });

    const receipt = await paidRegistry.execute(
      "email",
      {
        to: "elena@heliossystems.io",
        subject: "Confirmed SoHo operator dinner",
        text: "Hi Elena, thrilled to host you at our 6-seat SoHo systems builder dinner this Thursday evening.",
        attachments: [attachmentPath],
        mode: "send",
        isCommercial: true,
      },
      {
        spend: spendAuthFromCampaign(campaign, 1, { env }),
        idempotencyKey: "gmail-primary-send-1",
        campaignId: campaign.id,
      },
    );
    expect(receipt.ok).toBe(true);
    expect(receipt.provider).toBe("gmail_local");
    expect(receipt.amountCents).toBe(0);
    expect(receipt.externalRef).toMatch(/^gmail:thread:[A-Za-z0-9_-]+$/);

    const state = await mock.state();
    const sent = (state.sent ?? []) as Array<{
      to: string[];
      subject: string;
      bodyText: string;
      attachments: string[];
    }>;
    const lastSent = sent.at(-1);
    expect(lastSent?.to).toEqual(["elena@heliossystems.io"]);
    expect(lastSent?.subject).toBe("Confirmed SoHo operator dinner");
    expect(lastSent?.bodyText).toContain("Sent by The Network's AI assistant");
    expect(lastSent?.bodyText).toContain("Sent from Operator Chrome");
    expect(lastSent?.attachments).toEqual(["venue-brief.txt"]);
  }, 30_000);

  test("polls inbox & mailer-daemon bounces via Playwright, reconciles STOP/bounce/minor suppressions, and enforces warmup cap + CAPTCHA takeover", async () => {
    await mock.configure({ fault: "none", clearRows: true });
    for (const row of [
      {
        threadId: "t-reply-1",
        fromEmail: "elena@heliossystems.io",
        subject: "Re: Confirmed SoHo operator dinner",
        snippet: "Count me in for Thursday at 7pm!",
        receivedLabel: "10:15 AM",
        bucket: "inbox" as const,
      },
      {
        threadId: "t-stop-1",
        fromEmail: "optout@foundry.vc",
        subject: "Re: Salon invite",
        snippet: "STOP please remove me from future emails.",
        receivedLabel: "10:18 AM",
        bucket: "inbox" as const,
      },
      {
        threadId: "t-minor-1",
        fromEmail: "student@school.edu",
        subject: "Re: Event invite",
        snippet: "Thanks but I am 16 years old in high school.",
        receivedLabel: "10:20 AM",
        bucket: "inbox" as const,
      },
      {
        kind: "bounce" as const,
        threadId: "t-bounce-1",
        fromEmail: "mailer-daemon@googlemail.com",
        bouncedRecipient: "dead@invalid.test",
        subject: "Delivery Status Notification (Failure)",
        snippet: "550 5.1.1 Address not found: dead@invalid.test",
        receivedLabel: "10:22 AM",
        bucket: "bounce" as const,
      },
    ]) {
      await mock.inject(row);
    }

    const clock = new SimClock(Date.parse("2026-11-29T19:00:00Z"));
    const store = new MemoryMarketingStore({ clock });
    for (const email of ["elena@heliossystems.io", "optout@foundry.vc", "student@school.edu"]) {
      await store.upsertHuman({
        handleOrEmailHmac: email, displayLabel: "Marketing fixture contact", contactEmail: email,
        channel: "gmail_local", role: "venue",
      });
    }
    const env: Record<string, string | undefined> = {
      MARKETING_ENV: "dev",
      MARKETING_MOCK_BASE_URL: mockServices.url,
      MARKETING_GMAIL_ACCOUNT: "operator@example.test",
      MARKETING_GMAIL_BASE_URL: mock.baseUrl,
      HOME: tmpDir,
      MARKETING_GMAIL_SEND_ENABLED: "1",
      MARKETING_LIVE_SEND: "1",
      MARKETING_GMAIL_WARMUP_DAY: "1",
      MARKETING_GMAIL_DAILY_CAP: "2",
    };
    const compliance = new MarketingComplianceRuntime({ env, clock });
    const adapter = new GmailLocalAdapter({
      env,
      clock,
      store,
      compliance,
      accountIndex: 1,
      driver: createPlaywrightGmailDriver({ headless: true, env }),
    });

    const poll = await adapter.pollInbox({ limit: 20 });
    expect(poll.ok).toBe(true);
    expect(poll.repliesCount).toBe(1);
    expect(poll.stopsCount).toBe(1);
    expect(poll.bouncesCount).toBe(1);
    expect(poll.minorsCount).toBe(1);

    for (const blockedAddr of ["optout@foundry.vc", "dead@invalid.test", "student@school.edu"]) {
      const blocked = await adapter.send({
        to: blockedAddr,
        subject: "Follow up",
        text: "Following up on our earlier note about Thursday.",
        isCommercial: true,
      });
      expect(blocked.ok).toBe(false);
      expect(["blocked_stop", "blocked_policy"]).toContain(blocked.mode);
    }

    expect(gmailWarmupDailyCap(1)).toBe(5);
    expect(gmailWarmupDailyCap(5)).toBe(15);
    expect(gmailWarmupDailyCap(10)).toBe(30);
    expect(gmailWarmupDailyCap(20)).toBe(50);

    const s1 = await adapter.send({
      to: "alpha@builders.io",
      subject: "Builder dinner one",
      text: "Hi Alpha, loved your Rust storage engine talk in Brooklyn — saving a seat Thursday.",
      isCommercial: true,
      idempotencyKey: "wu-1",
    });
    expect(s1, s1.reason).toMatchObject({ ok: true });
    const s2 = await adapter.send({
      to: "beta@builders.io",
      subject: "Builder dinner two",
      text: "Hi Beta, saw your GPU kernel compiler release in SoHo — hosting a 6-seat dinner Monday.",
      isCommercial: true,
      idempotencyKey: "wu-2",
    });
    expect(s2.ok).toBe(true);
    const s3 = await adapter.send({
      to: "gamma@builders.io",
      subject: "Builder dinner three",
      text: "Hi Gamma, appreciated your distributed consensus essay — welcome to join Tuesday.",
      isCommercial: true,
      idempotencyKey: "wu-3",
    });
    expect(s3.ok).toBe(false);
    expect(s3.reason).toContain("warmup cap reached");

    await mock.setFault("captcha");
    const statusChallenge = await adapter.getStatus({ probeBrowser: true });
    expect(statusChallenge.ok).toBe(false);
    expect(statusChallenge.needsTakeover).toBe(true);
    expect(statusChallenge.status).toBe("needs_takeover");

    const blockedTakeover = await adapter.openDraft({
      to: "delta@builders.io",
      subject: "Blocked while takeover pending",
      text: "Should refuse before touching browser.",
      isCommercial: false,
    });
    expect(blockedTakeover.ok).toBe(false);
    expect(blockedTakeover.mode).toBe("needs_takeover");

    await mock.setFault("none");
    adapter.resolveTakeover();
    expect((await adapter.getStatus({ probeBrowser: true })).ok).toBe(true);
  }, 60_000);
});

describe("PaidAdapter mock URL routing & Apollo draft validation fixes", () => {
  test("routes Twilio Lookup and SMTP through MARKETING_MOCK_BASE_URL and validates Apollo VIP drafts", async () => {
    const mockServer = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 11 });
    try {
      const session = mockServer.registry.session();
      session.apollo.people.clear();
      session.apollo.organizations.clear();
      const org = {
        id: "org-ap-1",
        name: "manual_ui",
        primary_domain: "analytical.io",
        website_url: "https://analytical.io",
        industry: "Software",
        estimated_num_employees: 18,
        city: "New York",
        state: "NY",
        country: "United States",
      };
      session.apollo.organizations.set(org.id, org);
      session.apollo.people.set("ap-1", {
        id: "ap-1",
        first_name: "Ada",
        last_name: "Lovelace",
        name: "Ada Lovelace",
        title: "Founder",
        headline: "Founder at manual_ui",
        email: "ada@analytical.io",
        email_status: "verified",
        linkedin_url: "https://www.linkedin.com/in/ada-lovelace",
        city: "New York",
        state: "NY",
        country: "United States",
        organization_id: org.id,
        organization: org,
      });

      const clock = new SimClock(Date.parse("2026-11-29T20:00:00Z"));
      const store = new MemoryMarketingStore({ clock });
      const campaign = await store.createCampaign({
        id: "camp-mock-routes",
        slug: "camp-mock-routes",
        name: "Mock Route Verification",
        appId: "ntwrk",
        billingArmed: true,
        status: "active",
      });
      const env = {
        MARKETING_ENV: "dev",
        MARKETING_MOCK_BASE_URL: mockServer.url,
        APOLLO_API_KEY: "mock-apollo-key",
      };
      const paid = createPaidAdapterRegistry({ env, clock });

      const lookup = await paid.execute(
        "sms_voice",
        { toE164: "+12125550101", action: "lookup", optedIn: false },
        { spend: spendAuthFromCampaign(campaign, 2, { env }), idempotencyKey: "tw-lookup-1", preferredProvider: "twilio" },
      );
      expect(lookup.ok).toBe(true);
      expect(
        mockServer.traffic.query({ service: "twilio" }).some((e) => e.path.startsWith("/twilio/lookups/v2/PhoneNumbers/")),
      ).toBe(true);

      const smtp = await paid.execute(
        "email",
        { to: "ops@partner.io", subject: "SMTP mock", text: "Testing mock SMTP relay." },
        { spend: spendAuthFromCampaign(campaign, 1, { env }), idempotencyKey: "smtp-mock-1", preferredProvider: "smtp" },
      );
      expect(smtp.ok).toBe(true);
      expect(mockServer.traffic.query({ service: "smtp" }).some((e) => e.path === "/email/smtp/send")).toBe(true);

      const apollo = createApolloEnrichmentAdapter({ store, clock, env });
      const pipe = await apollo.runApolloVipPipeline({
        campaignId: campaign.id,
        city: "nyc",
        maxEnrich: 1,
        minPrestigeScore: 10,
        offerMode: "bilateral_intro",
        bilateralPeerSummary: "another founder",
        sharedExactProblem: "slop.cash crypto bounty",
      });
      const apolloPaths = mockServer.traffic.query({ service: "apollo" }).map((e) => e.path);
      expect(apolloPaths).toContain("/ops/apollo/v1/mixed_people/api_search");
      expect(apolloPaths).toContain("/ops/apollo/v1/people/match");
      expect(pipe.items[0]?.prospect?.inviteDraft).toBeNull();
      expect(pipe.items[0]?.prospect?.status).toBe("discovered");
      expect(pipe.items[0]?.skippedReason).toContain("invalid_vip_draft");
    } finally {
      await mockServer.stop(true);
    }
  });

  test("confines Gmail attachments to attachmentRoot and rejects traversal, symlinks, and dotfiles", async () => {
    const outerDir = await mkdtemp(join(tmpdir(), "ntwrk-gmail-att-outer-"));
    const rootDir = join(outerDir, "allowed");
    const secretFile = join(outerDir, "secret.txt");
    const dotEnvFile = join(rootDir, ".env");
    const validFile = join(rootDir, "deck.pdf");
    const escapeSymlink = join(rootDir, "escape.pdf");
    try {
      await mkdir(rootDir, { recursive: true });
      await writeFile(secretFile, "top-secret-data");
      await writeFile(dotEnvFile, "SECRET=1");
      await writeFile(validFile, "%PDF-1.4\nhello");
      await symlink(secretFile, escapeSymlink);

      const clock = new SimClock(Date.parse("2026-11-30T15:00:00.000Z"));
      const env = { NODE_ENV: "test", MARKETING_GMAIL_ACCOUNT: "operator@thenetwork.test" };
      const adapter = new GmailLocalAdapter({ env, clock });

      const noRoot = await adapter.dispatch({
        to: "partner@venue.nyc",
        subject: "Deck",
        text: "Sharing the deck for Thursday.",
        mode: "draft",
        isCommercial: false,
        forceDryRun: true,
        attachments: [validFile],
        requireAttachmentRoot: true,
      });
      expect(noRoot.ok).toBe(false);
      expect(noRoot.reason).toContain("MARKETING_GMAIL_ATTACHMENTS_ROOT");

      const traversal = await adapter.dispatch({
        to: "partner@venue.nyc",
        subject: "Deck",
        text: "Sharing the deck for Thursday.",
        mode: "draft",
        isCommercial: false,
        forceDryRun: true,
        attachments: [join(rootDir, "..", "secret.txt")],
        attachmentRoot: rootDir,
        requireAttachmentRoot: true,
      });
      expect(traversal.ok).toBe(false);
      expect(traversal.reason).toContain("escapes configured attachment root");

      const symlinkEscape = await adapter.dispatch({
        to: "partner@venue.nyc",
        subject: "Deck",
        text: "Sharing the deck for Thursday.",
        mode: "draft",
        isCommercial: false,
        forceDryRun: true,
        attachments: [escapeSymlink],
        attachmentRoot: rootDir,
        requireAttachmentRoot: true,
      });
      expect(symlinkEscape.ok).toBe(false);
      expect(symlinkEscape.reason).toContain("escapes configured attachment root");

      const dotfile = await adapter.dispatch({
        to: "partner@venue.nyc",
        subject: "Deck",
        text: "Sharing the deck for Thursday.",
        mode: "draft",
        isCommercial: false,
        forceDryRun: true,
        attachments: [dotEnvFile],
        attachmentRoot: rootDir,
        requireAttachmentRoot: true,
      });
      expect(dotfile.ok).toBe(false);
      expect(dotfile.reason).toContain("Dotfile");

      const allowed = await adapter.dispatch({
        to: "partner@venue.nyc",
        subject: "Deck",
        text: "Sharing the deck for Thursday.",
        mode: "draft",
        isCommercial: false,
        forceDryRun: true,
        attachments: [validFile],
        attachmentRoot: rootDir,
        requireAttachmentRoot: true,
      });
      expect(allowed.ok).toBe(true);
    } finally {
      await rm(outerDir, { recursive: true, force: true });
    }
  });

  test("ignores self-sent emails, quoted CAN-SPAM footers, and personal newsletters during STOP classification and poll reconciliation", async () => {
    const clock = new SimClock(Date.parse("2026-11-30T15:00:00.000Z"));
    const comp = new MarketingComplianceRuntime({ env: { NODE_ENV: "test" }, clock });
    const footer = comp.buildGmailLocalCanSpamFooter("shawgotbags@gmail.com");
    const envFooter = comp.buildCanSpamEmailEnvelope("shawgotbags@gmail.com", "email").footerText;

    const selfSent = classifyPolledGmailMessage(
      {
        threadId: "t-self-1",
        fromEmail: "shawgotbags@gmail.com",
        subject: "Self test",
        snippet: `Hello from local Gmail! ${envFooter.replace(/\n/g, " ")}`,
        receivedLabel: "1:55 PM",
      },
      "shawgotbags@gmail.com",
    );
    expect(selfSent.kind).toBe("self");
    expect(selfSent.isOptOut).toBe(false);

    const quotedReply = classifyPolledGmailMessage(
      {
        threadId: "t-reply-1",
        fromEmail: "venue@soho.nyc",
        subject: "Re: Quick intro in NYC",
        snippet: `Sounds great, let us meet Thursday at 4pm! On Mon wrote: ${footer.replace(/\n/g, " ")}`,
        receivedLabel: "2:00 PM",
      },
      "shawgotbags@gmail.com",
    );
    expect(quotedReply.kind).toBe("reply");
    expect(quotedReply.isOptOut).toBe(false);
    expect(stripQuotedEmailText(quotedReply.snippet)).toBe("Sounds great, let us meet Thursday at 4pm!");

    const newsletter = classifyPolledGmailMessage(
      {
        threadId: "t-news-1",
        fromEmail: "newsletter@substack.com",
        subject: "Weekly digest",
        snippet: "Top stories this week. Unsubscribe from this newsletter.",
        receivedLabel: "2:05 PM",
      },
      "shawgotbags@gmail.com",
    );
    expect(newsletter.kind).toBe("ignored");
    expect(newsletter.isOptOut).toBe(false);

    const store = new MemoryMarketingStore({ clock });
    await store.upsertHuman({
      handleOrEmailHmac: "tracked-optout",
      displayLabel: "Tracked Prospect",
      channel: "gmail_local",
      role: "venue",
      city: "nyc",
      contactEmail: "tracked@venue.nyc",
    });

    const adapter = new GmailLocalAdapter({
      account: "shawgotbags@gmail.com",
      clock,
      store,
      compliance: comp,
      driver: {
        kind: "playwright_cdp",
        run: () =>
          Promise.resolve({
            status: "polled",
            cdpConnected: true,
            activeAccount: "shawgotbags@gmail.com",
            messages: [
              {
                threadId: "t-self-1",
                fromEmail: "shawgotbags@gmail.com",
                subject: "Self test",
                snippet: `Checking local Gmail ${envFooter.replace(/\n/g, " ")}`,
                receivedLabel: "1:55 PM",
              },
              {
                threadId: "t-news-1",
                fromEmail: "newsletter@substack.com",
                subject: "Digest",
                snippet: "Unsubscribe instantly from Substack",
                receivedLabel: "2:00 PM",
              },
              {
                threadId: "t-untracked-1",
                fromEmail: "random-friend@personal.org",
                subject: "Weekend",
                snippet: "STOP by my place later!",
                receivedLabel: "2:02 PM",
              },
              {
                threadId: "t-tracked-stop",
                fromEmail: "tracked@venue.nyc",
                subject: "Re: Partnership",
                snippet: "STOP please remove me",
                receivedLabel: "2:04 PM",
              },
            ],
          }),
      },
    });

    const poll = await adapter.pollInbox({ limit: 20 });
    expect(poll.ok).toBe(true);
    expect(poll.stopsCount).toBe(1);
    expect(comp.suppression.check({ kind: "email", value: "shawgotbags@gmail.com", scope: "marketing" }).suppressed).toBe(false);
    expect(comp.suppression.check({ kind: "email", value: "newsletter@substack.com", scope: "marketing" }).suppressed).toBe(false);
    expect(comp.suppression.check({ kind: "email", value: "random-friend@personal.org", scope: "marketing" }).suppressed).toBe(false);
    expect(comp.suppression.check({ kind: "email", value: "tracked@venue.nyc", scope: "marketing" }).suppressed).toBe(true);
  });

  test("persists warmup count, takeover state, lastPollAt, and idempotency receipts across adapter restarts via hydrateFromStore", async () => {
    const clock = new SimClock(Date.parse("2026-11-30T15:00:00.000Z"));
    const store = new MemoryMarketingStore({ clock });
    let driverStatus: "sent" | "needs_takeover" = "sent";
    const env = {
      NODE_ENV: "test",
      MARKETING_GMAIL_ACCOUNT: "operator@thenetwork.test",
      MARKETING_GMAIL_SEND_ENABLED: "1",
      MARKETING_LIVE_SEND: "1",
      MARKETING_GMAIL_DRIVER: "playwright_cdp",
    };

    const makeDriver = () => ({
      kind: "playwright_cdp" as const,
      detectDebugEndpoint: () => Promise.resolve("http://127.0.0.1:9222/devtools/browser/test"),
      run: (req: { action: string }) => {
        if (req.action === "poll") {
          return Promise.resolve({
            status: "polled" as const,
            cdpConnected: true,
            activeAccount: "operator@thenetwork.test",
            messages: [],
          });
        }
        return Promise.resolve({
          status: driverStatus,
          cdpConnected: true,
          activeAccount: "operator@thenetwork.test",
          threadId: driverStatus === "sent" ? "thr-persist-1" : null,
          reason: driverStatus === "needs_takeover" ? "captcha_detected" : undefined,
        });
      },
    });

    const adapterA = new GmailLocalAdapter({ env, clock, store, driver: makeDriver() });
    const preview = await adapterA.send({
      to: "alice@partner.nyc", subject: "Hello Alice", text: "Wanted to share our SoHo event schedule for Thursday.",
      idempotencyKey: "persist-send-1", forceDryRun: true,
    });
    expect(preview.mode).toBe("dry_run");
    const sendRes = await adapterA.send({
      to: "alice@partner.nyc",
      subject: "Hello Alice",
      text: "Wanted to share our SoHo event schedule for Thursday.",
      idempotencyKey: "persist-send-1",
    });
    expect(sendRes.ok).toBe(true);
    expect(sendRes.externalRef).toBe("gmail:thread:thr-persist-1");
    await adapterA.pollInbox({ limit: 5 });

    driverStatus = "needs_takeover";
    const blocked = await adapterA.send({
      to: "bob@partner.nyc",
      subject: "Hello Bob",
      text: "Sharing a quick Brooklyn intro note for Friday.",
      idempotencyKey: "persist-send-2",
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.mode).toBe("needs_takeover");

    const adapterB = new GmailLocalAdapter({ env, clock, store, driver: makeDriver() });
    const hydrated = await adapterB.hydrateFromStore();
    expect(hydrated).toBe(true);
    const restoredStatus = await adapterB.getStatus({ probeBrowser: false });
    expect(restoredStatus.sentToday).toBe(1);
    expect(restoredStatus.needsTakeover).toBe(true);
    expect(restoredStatus.takeoverReason).toBe("captcha_detected");
    expect(restoredStatus.lastPollAt).toBeTruthy();

    const replayed = await adapterB.send({
      to: "alice@partner.nyc",
      subject: "Hello Alice",
      text: "Wanted to share our SoHo event schedule for Thursday.",
      idempotencyKey: "persist-send-1",
    });
    expect(replayed.ok).toBe(true);
    expect(replayed.externalRef).toBe("gmail:thread:thr-persist-1");

    adapterB.resolveTakeover();
    const afterResolve = await adapterB.getStatus({ probeBrowser: false });
    expect(afterResolve.needsTakeover).toBe(false);
  });

  test("playwright_cdp exposes detectDebugEndpoint and detects Chrome 136+ DevToolsActivePort even when /json/version returns 404", async () => {
    const home = await mkdtemp(join(tmpdir(), "ntwrk-cdp-404-"));
    const server = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("Not Found", { status: 404 }),
    });
    try {
      const profileDir =
        process.platform === "darwin"
          ? join(home, "Library/Application Support/Google/Chrome")
          : join(home, ".config/google-chrome");
      await mkdir(profileDir, { recursive: true });
      await symlink(`host-${process.pid}`, join(profileDir, "SingletonLock"));
      await writeFile(
        join(profileDir, "DevToolsActivePort"),
        `${server.port}\n/devtools/browser/chrome-158-uuid\n`,
      );
      const env = {
        NODE_ENV: "test",
        HOME: home,
        MARKETING_GMAIL_ACCOUNT: "operator@thenetwork.test",
        MARKETING_GMAIL_DRIVER: "playwright_cdp",
      };
      const adapter = new GmailLocalAdapter({ env });
      const status = await adapter.getStatus({ probeBrowser: false });
      expect(status.driver).toBe("playwright_cdp");
      expect(status.cdpReachable).toBe(true);
      expect(status.status).toBe("unchecked");
    } finally {
      await server.stop(true);
      await rm(home, { recursive: true, force: true });
    }
  });

  test("enforces email-only HumanPartner safety, ALLOWLIST_ONLY mode, and isolates untracked bounces from Gmail circuit breaker", async () => {
    const clock = new SimClock(Date.parse("2026-12-03T15:00:00Z"));
    const env: Record<string, string | undefined> = {
      MARKETING_ENV: "dev",
      MARKETING_GMAIL_ACCOUNT: "operator@thenetwork.test",
      MARKETING_GMAIL_SEND_ENABLED: "1",
      MARKETING_LIVE_SEND: "1",
      LIVE_TEST_CONFIRM_LIVE_SEND: "ALLOWLIST_ONLY",
      LIVE_TEST_ALLOWLIST_EMAILS: "allowed@example.test,stopped@example.test,minor@example.test",
    };
    const store = new MemoryMarketingStore({ clock });
    const compliance = new MarketingComplianceRuntime({ clock, env });

    const stoppedHash = keyedContactHash("email", "stopped@example.test", env)!;
    const minorHash = keyedContactHash("email", "minor@example.test", env)!;
    const trackedBounceHash = keyedContactHash("email", "tracked-bounce@example.test", env)!;
    await store.upsertHuman({
      id: "h-stopped",
      handleOrEmailHmac: stoppedHash,
      displayLabel: "Stopped Person",
      channel: "email",
      role: "creator",
      contactEmail: "stopped@example.test",
      lowestAge: 28,
      stopped: true,
    });
    await store.upsertHuman({
      id: "h-minor",
      handleOrEmailHmac: minorHash,
      displayLabel: "Minor Person",
      channel: "email",
      role: "creator",
      contactEmail: "minor@example.test",
      lowestAge: 16,
    });
    await store.upsertHuman({
      id: "h-tracked-bounce",
      handleOrEmailHmac: trackedBounceHash,
      displayLabel: "Tracked Bounce",
      channel: "email",
      role: "creator",
      contactEmail: "tracked-bounce@example.test",
      lowestAge: 25,
    });

    let pollBatch: Array<{ threadId: string; fromEmail: string; bouncedRecipient?: string; subject: string; snippet: string; receivedLabel: string }> = [];
    const adapter = new GmailLocalAdapter({
      env,
      clock,
      store,
      runtimeState: store,
      compliance,
      driver: {
        kind: "playwright_cdp",
        run(req) {
          if (req.action === "poll") {
            return Promise.resolve({
              status: "polled" as const,
              cdpConnected: true,
              activeAccount: "operator@thenetwork.test",
              messages: pollBatch,
            });
          }
          return Promise.resolve({
            status: "sent" as const,
            cdpConnected: true,
            activeAccount: "operator@thenetwork.test",
            threadId: "thread-live-ok",
            toastConfirmed: true,
          });
        },
      },
    });

    const blockedStopped = await adapter.dispatch({
      to: "stopped@example.test",
      subject: "Operational update",
      text: "Hello without humanId.",
      mode: "send",
      isCommercial: false,
    });
    expect(blockedStopped.ok).toBe(false);
    expect(blockedStopped.mode).toBe("blocked_stop");

    const blockedMinor = await adapter.dispatch({
      to: "minor@example.test",
      subject: "Operational update",
      text: "Hello without humanId.",
      mode: "send",
      isCommercial: false,
    });
    expect(blockedMinor.ok).toBe(false);
    expect(blockedMinor.mode).toBe("blocked_policy");

    const blockedUnlisted = await adapter.dispatch({
      to: "unlisted@example.test",
      subject: "Operational update",
      text: "Hello unlisted recipient.",
      mode: "send",
      isCommercial: false,
    });
    expect(blockedUnlisted.ok).toBe(false);
    expect(blockedUnlisted.mode).toBe("blocked_policy");

    const allowedSend = await adapter.dispatch({
      to: "allowed@example.test",
      subject: "Operational update",
      text: "Hello allowlisted recipient.",
      mode: "send",
      isCommercial: false,
    });
    expect(allowedSend.ok).toBe(true);
    expect(allowedSend.mode).toBe("send");

    const beforeUntrackedBounces = compliance.getBreaker("paid:email:gmail_local").snapshot().window.hardBounces;
    pollBatch = [
      {
        threadId: "t-personal-bounce",
        fromEmail: "mailer-daemon@googlemail.com",
        bouncedRecipient: "personal-friend@outside.test",
        subject: "Delivery Status Notification (Failure)",
        snippet: "Address not found for personal-friend@outside.test",
        receivedLabel: "10:00 AM",
      },
    ];
    await adapter.pollInbox({ reconcile: true });
    expect(compliance.getBreaker("paid:email:gmail_local").snapshot().window.hardBounces).toBe(beforeUntrackedBounces);

    pollBatch = [
      {
        threadId: "t-tracked-bounce",
        fromEmail: "mailer-daemon@googlemail.com",
        bouncedRecipient: "tracked-bounce@example.test",
        subject: "Delivery Status Notification (Failure)",
        snippet: "Address not found for tracked-bounce@example.test",
        receivedLabel: "10:05 AM",
      },
    ];
    await adapter.pollInbox({ reconcile: true });
    expect(compliance.getBreaker("paid:email:gmail_local").snapshot().window.hardBounces).toBe(beforeUntrackedBounces + 1);
  });
});
