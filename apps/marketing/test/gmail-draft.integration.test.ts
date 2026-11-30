import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { serveHttp, type HttpServer } from "../../../packages/core/src/runtime/http.ts";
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

interface MockGmailRow {
  threadId: string;
  fromEmail: string;
  bouncedRecipient?: string;
  subject: string;
  snippet: string;
  receivedLabel: string;
  bucket: "inbox" | "bounce";
}

interface MockGmailSentRecord {
  threadId: string;
  account: string;
  to: string;
  subject: string;
  body: string;
  attachments: string[];
}

async function startMockGmailServer(): Promise<{
  server: HttpServer;
  url: string;
  sent: MockGmailSentRecord[];
  rows: MockGmailRow[];
  setFault: (fault: "none" | "captcha" | "session_expired") => void;
}> {
  const sent: MockGmailSentRecord[] = [];
  const rows: MockGmailRow[] = [];
  let fault: "none" | "captcha" | "session_expired" = "none";
  let seq = 0;

  const slotAccounts: Record<string, string> = {
    "0": "personal@example.test",
    "1": "operator@example.test",
  };

  const server = await serveHttp({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/api/mock-sent") {
        const body = (await req.json()) as Omit<MockGmailSentRecord, "threadId">;
        const threadId = `thread-${++seq}`;
        sent.push({ threadId, ...body });
        return new Response(JSON.stringify({ ok: true, threadId }), {
          headers: { "content-type": "application/json" },
        });
      }

      if (fault === "captcha") {
        return new Response(
          `<!doctype html><html><body><div id="captcha" data-ntwrk-takeover="needs_takeover" data-ntwrk-reason="captcha_or_2fa_challenge_detected"><h1>Verify it's you</h1><p>Complete security check.</p></div></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }

      if (fault === "session_expired") {
        return new Response(
          `<!doctype html><html><body><form action="/ServiceLogin"><input type="password" name="Passwd" /></form></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }

      const slotMatch = /^\/mail\/u\/(\d+)\//.exec(url.pathname);
      const slot = slotMatch?.[1] ?? "0";
      const account = slotAccounts[slot] ?? "unknown@example.test";
      const rowsJson = JSON.stringify(rows);

      const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Mock Gmail</title>
<style>
  body { font-family: sans-serif; margin: 16px; }
  .minimized { height: 32px; overflow: hidden; border: 1px solid #ccc; }
  .compose { height: 420px; width: 480px; border: 1px solid #333; padding: 12px; margin-top: 8px; }
  .toast { position: fixed; bottom: 16px; left: 16px; background: #222; color: #fff; padding: 8px 12px; }
</style>
</head>
<body>
  <header>
    <a aria-label="Google Account: Operator&#10;(${account})${slot === "1" ? ", Google membership" : ""}" href="https://accounts.google.com/SignOutOptions">${account}</a>
    <div gh="cm" role="button" id="compose-btn" style="display:inline-block;padding:8px 16px;border:1px solid #000;cursor:pointer;">Compose</div>
  </header>

  <main role="main">
    <table role="grid"><tbody id="rows"></tbody></table>
  </main>

  <div role="dialog" class="minimized" id="stale-minimized">
    <input name="subjectbox" style="display:none" />
    <input type="file" name="Filedata" />
  </div>

  <div role="dialog" class="compose" id="preexisting-open">
    <input aria-label="To recipients" value="old@example.test" />
    <input name="subjectbox" value="Existing draft" />
    <div aria-label="Message Body" contenteditable="true">Old draft body</div>
  </div>

  <div id="dialogs"></div>
  <div id="toasts"></div>

  <script>
    const ALL_ROWS = ${rowsJson};
    const ACTIVE_ACCOUNT = ${JSON.stringify(account)};

    function renderRows() {
      const hash = decodeURIComponent(location.hash || "");
      const isBounceSearch = /mailer-daemon|postmaster/i.test(hash);
      const filtered = ALL_ROWS.filter(r => isBounceSearch ? r.bucket === "bounce" : r.bucket === "inbox");
      const tbody = document.getElementById("rows");
      tbody.innerHTML = "";
      for (const r of filtered) {
        const tr = document.createElement("tr");
        tr.className = "zA";
        tr.setAttribute("role", "row");
        tr.setAttribute("data-legacy-thread-id", r.threadId);
        if (r.bouncedRecipient) tr.setAttribute("data-ntwrk-bounce-to", r.bouncedRecipient);
        tr.innerHTML =
          '<td><span email="' + r.fromEmail + '">' + r.fromEmail + '</span></td>' +
          '<td><span class="bog">' + r.subject + '</span><span class="y2"> - ' + r.snippet + '</span></td>' +
          '<td class="xW"><span title="' + r.receivedLabel + '">' + r.receivedLabel + '</span></td>';
        tbody.appendChild(tr);
      }
    }
    window.addEventListener("hashchange", renderRows);
    renderRows();

    let dialogSeq = 0;
    function openComposeDialog() {
      const id = "compose-" + (++dialogSeq);
      const dlg = document.createElement("div");
      dlg.setAttribute("role", "dialog");
      dlg.className = "compose";
      dlg.id = id;
      dlg.innerHTML =
        '<div class="chips"></div>' +
        '<input aria-label="To recipients" type="text" style="width:100%;height:28px;" />' +
        '<input name="subjectbox" type="text" style="width:100%;height:28px;margin-top:6px;" />' +
        '<div aria-label="Message Body" role="textbox" contenteditable="true" style="width:100%;height:180px;border:1px solid #999;margin-top:6px;">' +
          '<div class="gmail_signature">-- <br/>Sent from Operator Chrome</div>' +
        '</div>' +
        '<input type="file" name="Filedata" />' +
        '<div class="attachments"></div>' +
        '<div role="button" aria-label="Send (⌘Enter)" style="display:inline-block;padding:6px 14px;background:#0b57d0;color:#fff;margin-top:8px;cursor:pointer;">Send</div>';

      const toInput = dlg.querySelector('input[aria-label="To recipients"]');
      const chips = dlg.querySelector('.chips');
      const subInput = dlg.querySelector('input[name="subjectbox"]');
      const bodyDiv = dlg.querySelector('div[aria-label="Message Body"]');
      const fileInput = dlg.querySelector('input[type="file"][name="Filedata"]');
      const attBox = dlg.querySelector('.attachments');
      const sendBtn = dlg.querySelector('[role="button"][aria-label^="Send"]');

      const commitToChip = () => {
        const val = toInput.value.trim();
        if (val && !val.includes("\\t") && val.includes("@")) {
          const chip = document.createElement("span");
          chip.setAttribute("data-hovercard-id", val);
          const inner = document.createElement("span");
          inner.setAttribute("data-hovercard-id", val);
          inner.textContent = val;
          chip.appendChild(inner);
          chips.appendChild(chip);
          toInput.value = "";
        }
      };

      toInput.addEventListener("keydown", (e) => {
        if (e.key === "Tab") {
          e.preventDefault();
          toInput.value += "\\t";
        } else if (e.key === "Enter") {
          e.preventDefault();
          commitToChip();
        }
      });

      toInput.addEventListener("blur", commitToChip);

      const uploadedNames = [];
      fileInput.addEventListener("change", () => {
        for (const f of fileInput.files || []) {
          uploadedNames.push(f.name);
          const span = document.createElement("span");
          span.textContent = f.name + " (" + Math.max(1, Math.round(f.size / 1024)) + "K)";
          attBox.appendChild(span);
        }
        fileInput.value = "";
      });

      sendBtn.addEventListener("click", async () => {
        const chipEl = chips.querySelector("[data-hovercard-id]");
        const to = chipEl ? chipEl.getAttribute("data-hovercard-id") : "";
        const res = await fetch("/api/mock-sent", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            account: ACTIVE_ACCOUNT,
            to,
            subject: subInput.value,
            body: bodyDiv.innerText,
            attachments: uploadedNames,
          }),
        });
        const data = await res.json();
        dlg.remove();
        const toast = document.createElement("div");
        toast.className = "toast";
        toast.setAttribute("role", "alert");
        toast.setAttribute("data-ntwrk-sent-toast", "1");
        toast.setAttribute("data-ntwrk-thread-id", data.threadId);
        toast.innerHTML = 'Message sent <a id="link_vsm" href="#sent/' + data.threadId + '" data-ntwrk-thread-id="' + data.threadId + '">View message</a>';
        document.getElementById("toasts").appendChild(toast);
      });

      document.getElementById("dialogs").appendChild(dlg);
    }

    document.getElementById("compose-btn").addEventListener("click", openComposeDialog);
  </script>
</body>
</html>`;
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });

  return {
    server,
    url: server.url.toString().replace(/\/$/, ""),
    sent,
    rows,
    setFault: (next) => {
      fault = next;
    },
  };
}

describe.skipIf(!isPlaywrightAvailable())("Local-Device Gmail (gmail_local) real Playwright Mock Gmail E2E", () => {
  let mock: Awaited<ReturnType<typeof startMockGmailServer>>;
  let tmpDir: string;
  let attachmentPath: string;

  beforeAll(async () => {
    mock = await startMockGmailServer();
    tmpDir = await mkdtemp(join(tmpdir(), "ntwrk-gmail-e2e-"));
    attachmentPath = join(tmpDir, "venue-brief.txt");
    await writeFile(attachmentPath, "SoHo venue walkthrough brief for Thursday.");
  });

  afterAll(async () => {
    await mock.server.stop(true);
    await rm(tmpDir, { recursive: true, force: true });
  });

  test("probes multi-account slot, opens signature-safe draft with attachment, and sends with Message sent toast + thread ID without RESEND_API_KEY", async () => {
    mock.setFault("none");
    const clock = new SimClock(Date.parse("2026-11-29T18:00:00Z"));
    const store = new MemoryMarketingStore({ clock });
    const env: Record<string, string | undefined> = {
      MARKETING_ENV: "dev",
      MARKETING_GMAIL_ACCOUNT: "operator@example.test",
      MARKETING_GMAIL_BASE_URL: mock.url,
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
      driver: createPlaywrightGmailDriver({ headless: true }),
    });

    const status = await adapter.getStatus({ probeBrowser: true });
    expect(status.ok).toBe(true);
    expect(status.cdpConnected).toBe(true);
    expect(status.account).toBe("operator@example.test");
    expect(status.dailyCap).toBe(5);
    expect(status.remainingToday).toBe(5);

    // 1. Draft mode preserves signature, avoids Tab trap, attaches file
    const draftRes = await adapter.openDraft({
      to: "elena@heliossystems.io",
      subject: "SoHo operator table Thursday",
      text: "Hi Elena, read your distributed systems benchmark and wanted to invite you to a quiet 6-seat dinner.",
      attachments: [attachmentPath],
      isCommercial: true,
      campaignId: "camp-nyc",
    });
    expect(draftRes, draftRes.reason).toMatchObject({ ok: true, mode: "draft", status: "open_for_review" });

    // 2. Allowlist blocks unapproved recipient before opening browser
    const blockedAllow = await adapter.send({
      to: "stranger@other.io",
      subject: "Hello stranger",
      text: "Hi there, quick note about Thursday.",
      isCommercial: true,
    });
    expect(blockedAllow.ok).toBe(false);
    expect(blockedAllow.mode).toBe("blocked_policy");
    expect(blockedAllow.reason).toContain("live_allowlist_blocked");

    // 3. Send mode via PaidAdapterRegistry (gmail_local Provider #1, $0, NO RESEND_API_KEY, NO MARKETING_LIVE_BILLING!)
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
    expect(receipt.externalRef).toMatch(/^gmail:thread:thread-\d+$/);

    const lastSent = mock.sent.at(-1);
    expect(lastSent?.to).toBe("elena@heliossystems.io");
    expect(lastSent?.subject).toBe("Confirmed SoHo operator dinner");
    expect(lastSent?.body).toContain("Sent by The Network's AI assistant");
    expect(lastSent?.body).toContain("Sent from Operator Chrome");
    expect(lastSent?.attachments).toEqual(["venue-brief.txt"]);
  }, 30_000);

  test("polls inbox & mailer-daemon bounces via Playwright, reconciles STOP/bounce/minor suppressions, and enforces warmup cap + CAPTCHA takeover", async () => {
    mock.setFault("none");
    mock.rows.length = 0;
    mock.rows.push(
      {
        threadId: "t-reply-1",
        fromEmail: "elena@heliossystems.io",
        subject: "Re: Confirmed SoHo operator dinner",
        snippet: "Count me in for Thursday at 7pm!",
        receivedLabel: "10:15 AM",
        bucket: "inbox",
      },
      {
        threadId: "t-stop-1",
        fromEmail: "optout@foundry.vc",
        subject: "Re: Salon invite",
        snippet: "STOP please remove me from future emails.",
        receivedLabel: "10:18 AM",
        bucket: "inbox",
      },
      {
        threadId: "t-minor-1",
        fromEmail: "student@school.edu",
        subject: "Re: Event invite",
        snippet: "Thanks but I am 16 years old in high school.",
        receivedLabel: "10:20 AM",
        bucket: "inbox",
      },
      {
        threadId: "t-bounce-1",
        fromEmail: "mailer-daemon@googlemail.com",
        bouncedRecipient: "dead@invalid.test",
        subject: "Delivery Status Notification (Failure)",
        snippet: "550 5.1.1 Address not found: dead@invalid.test",
        receivedLabel: "10:22 AM",
        bucket: "bounce",
      },
    );

    const clock = new SimClock(Date.parse("2026-11-29T19:00:00Z"));
    const store = new MemoryMarketingStore({ clock });
    const env: Record<string, string | undefined> = {
      MARKETING_ENV: "dev",
      MARKETING_GMAIL_ACCOUNT: "operator@example.test",
      MARKETING_GMAIL_BASE_URL: mock.url,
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
      driver: createPlaywrightGmailDriver({ headless: true }),
    });

    const poll = await adapter.pollInbox({ limit: 20 });
    expect(poll.ok).toBe(true);
    expect(poll.repliesCount).toBe(1);
    expect(poll.stopsCount).toBe(1);
    expect(poll.bouncesCount).toBe(1);
    expect(poll.minorsCount).toBe(1);

    // Subsequent send to STOP / bounced / minor addresses is immediately blocked!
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

    // Warmup cap enforcement (cap=2 on day 1; staged ramp 5 -> 15 -> 30 -> 50)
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

    // CAPTCHA challenge fails closed with needs_takeover (never bypassed!)
    mock.setFault("captcha");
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

    mock.setFault("none");
    adapter.resolveTakeover();
    expect((await adapter.getStatus({ probeBrowser: true })).ok).toBe(true);
  }, 30_000);
});

describe("PaidAdapter mock URL routing & Apollo draft validation fixes", () => {
  test("routes Twilio Lookup and SMTP through MARKETING_MOCK_BASE_URL and validates Apollo VIP drafts", async () => {
    const requestedPaths: string[] = [];
    const mockServer = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        const u = new URL(req.url);
        requestedPaths.push(u.pathname);
        if (u.pathname.startsWith("/twilio/lookups/v2/PhoneNumbers/")) {
          return new Response(JSON.stringify({ line_type_intelligence: { type: "mobile" } }), {
            headers: { "content-type": "application/json" },
          });
        }
        if (u.pathname === "/email/smtp/send") {
          return new Response(JSON.stringify({ messageId: "smtp-mock-1" }), {
            headers: { "content-type": "application/json" },
          });
        }
        if (u.pathname === "/apollo/api/v1/mixed_people/api_search") {
          return new Response(
            JSON.stringify({
              people: [
                {
                  id: "ap-1",
                  first_name: "Ada",
                  last_name: "Lovelace",
                  title: "Founder",
                  organization: { name: "Analytical Engines", primary_domain: "analytical.io" },
                  has_email: true,
                },
              ],
            }),
            { headers: { "content-type": "application/json" } },
          );
        }
        if (u.pathname === "/apollo/api/v1/people/match") {
          return new Response(
            JSON.stringify({
              person: {
                id: "ap-1",
                first_name: "Ada",
                last_name: "Lovelace",
                name: "Ada Lovelace",
                title: "open_data",
                organization: { name: "manual_ui", primary_domain: "analytical.io" },
                email: "ada@analytical.io",
                email_status: "verified",
              },
            }),
            { headers: { "content-type": "application/json" } },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    });

    try {
      const mockBase = mockServer.url.toString().replace(/\/$/, "");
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
      const env = { MARKETING_ENV: "dev", MARKETING_MOCK_BASE_URL: mockBase };
      const paid = createPaidAdapterRegistry({ env, clock });

      const lookup = await paid.execute(
        "sms_voice",
        { toE164: "+12125550101", action: "lookup", optedIn: false },
        { spend: spendAuthFromCampaign(campaign, 2, { env }), idempotencyKey: "tw-lookup-1", preferredProvider: "twilio" },
      );
      expect(lookup.ok).toBe(true);
      expect(requestedPaths.some((p) => p.startsWith("/twilio/lookups/v2/PhoneNumbers/"))).toBe(true);

      const smtp = await paid.execute(
        "email",
        { to: "ops@partner.io", subject: "SMTP mock", text: "Testing mock SMTP relay." },
        { spend: spendAuthFromCampaign(campaign, 1, { env }), idempotencyKey: "smtp-mock-1", preferredProvider: "smtp" },
      );
      expect(smtp.ok).toBe(true);
      expect(requestedPaths).toContain("/email/smtp/send");

      const apollo = createApolloEnrichmentAdapter({ store, clock, env });
      const pipe = await apollo.runApolloVipPipeline({
        campaignId: campaign.id,
        city: "nyc",
        maxEnrich: 1,
        minPrestigeScore: 10,
      });
      expect(requestedPaths).toContain("/apollo/api/v1/mixed_people/api_search");
      expect(requestedPaths).toContain("/apollo/api/v1/people/match");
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
      const env = { MARKETING_GMAIL_ACCOUNT: "operator@thenetwork.test" };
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
    const comp = new MarketingComplianceRuntime({ env: {}, clock });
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
});
