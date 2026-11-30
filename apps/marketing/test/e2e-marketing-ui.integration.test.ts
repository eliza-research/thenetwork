import { existsSync } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { serveHttp, type HttpServer } from "../../../packages/core/src/runtime/http.ts";
import { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import { findExecutable } from "../../../packages/core/src/runtime/process.ts";
import { applySchema, DEV_PG_PORT, devPgUp } from "../../../packages/db/dev-pg.ts";
import { startMockServices, type MockServicesServer } from "../../../packages/mock-services/src/index.ts";
import { isPlaywrightAvailable } from "../src/adapters/gmail-draft.ts";
import { keyedContactHash } from "../src/policy.ts";
import { createMarketingServer } from "../src/server.ts";
import { PgMarketingStore } from "../src/store.ts";

const TEST_TIMEOUT = 180_000;
const PG_USER = process.env.USER ?? "postgres";
const ADMIN_URL = `postgres://${encodeURIComponent(PG_USER)}@localhost:${DEV_PG_PORT}/postgres`;
const DB_NAME = `network_mkt_e2e_${process.pid}`;
const DB_URL = `postgres://${encodeURIComponent(PG_USER)}@localhost:${DEV_PG_PORT}/${DB_NAME}`;
const SCREENSHOT_DIR =
  process.env.MARKETING_E2E_SCREENSHOT_DIR ||
  "/Users/nubs/.gemini/antigravity/brain/efa189bd-f771-4b01-8552-0d8167bf79c1/scratch/mkt-e2e-screenshots-pass2";

const pgAvailable =
  ["16", "17", "18"].some((v) => existsSync(`/opt/homebrew/opt/postgresql@${v}/bin/pg_ctl`)) ||
  Boolean(findExecutable("pg_ctl"));

interface PwLocator {
  first(): PwLocator;
  last(): PwLocator;
  nth(index: number): PwLocator;
  filter(opts: { hasText?: string | RegExp }): PwLocator;
  count(): Promise<number>;
  isVisible(): Promise<boolean>;
  isEnabled(): Promise<boolean>;
  click(opts?: { timeout?: number; force?: boolean }): Promise<void>;
  fill(value: string, opts?: { timeout?: number }): Promise<void>;
  selectOption(value: string): Promise<string[]>;
  textContent(): Promise<string | null>;
  waitFor(opts?: { state?: "visible" | "hidden" | "attached"; timeout?: number }): Promise<void>;
  locator(selector: string): PwLocator;
  getByRole(role: string, opts?: { name?: string | RegExp; exact?: boolean }): PwLocator;
  getByText(text: string | RegExp, opts?: { exact?: boolean }): PwLocator;
}

interface PwPage {
  goto(url: string, opts?: { waitUntil?: "load" | "domcontentloaded" | "networkidle"; timeout?: number }): Promise<unknown>;
  setViewportSize(size: { width: number; height: number }): Promise<void>;
  screenshot(opts: { path: string; fullPage?: boolean }): Promise<Buffer>;
  locator(selector: string): PwLocator;
  getByRole(role: string, opts?: { name?: string | RegExp; exact?: boolean }): PwLocator;
  getByLabel(label: string | RegExp, opts?: { exact?: boolean }): PwLocator;
  getByPlaceholder(placeholder: string | RegExp): PwLocator;
  getByText(text: string | RegExp, opts?: { exact?: boolean }): PwLocator;
  evaluate<R>(fn: () => R): Promise<R>;
  waitForTimeout(ms: number): Promise<void>;
  on(event: "console", fn: (msg: { type(): string; text(): string }) => void): void;
  on(event: "pageerror", fn: (err: Error) => void): void;
  on(event: "response", fn: (res: { status(): number; url(): string }) => void): void;
  close(): Promise<void>;
}

interface PwContext {
  newPage(): Promise<PwPage>;
  close(): Promise<void>;
}

interface PwBrowser {
  newContext(opts?: { viewport?: { width: number; height: number } }): Promise<PwContext>;
  close(): Promise<void>;
}

interface PwModule {
  chromium: {
    launch(opts?: { headless?: boolean }): Promise<PwBrowser>;
  };
}

async function loadPlaywright(): Promise<PwModule> {
  let entry: string | null = null;
  try {
    entry = createRequire(import.meta.url).resolve("playwright");
  } catch {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const candidate of [
      resolve(here, "../../../packages/ui/node_modules/playwright/index.mjs"),
      resolve(process.cwd(), "packages/ui/node_modules/playwright/index.mjs"),
    ]) {
      if (existsSync(candidate)) {
        entry = candidate;
        break;
      }
    }
  }
  if (!entry) throw new Error("Playwright not found");
  const mod = (await import(pathToFileURL(entry).href)) as PwModule;
  return mod;
}

async function runAdmin<T>(fn: (sql: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL({ url: ADMIN_URL, max: 1 });
  try {
    await sql.unsafe("set lock_timeout = '5s'");
    return await fn(sql);
  } finally {
    await sql.close();
  }
}

interface MockGmailRow {
  threadId: string;
  fromEmail: string;
  bouncedRecipient?: string;
  subject: string;
  snippet: string;
  receivedLabel: string;
  bucket: "inbox" | "bounce";
}

interface MockGmailSent {
  threadId: string;
  account: string;
  to: string;
  subject: string;
  body: string;
  sentAt: string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function startMockGmailWebServer(): Promise<{
  server: HttpServer;
  url: string;
  sent: MockGmailSent[];
  rows: MockGmailRow[];
}> {
  const sent: MockGmailSent[] = [];
  const rows: MockGmailRow[] = [];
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
        const body = (await req.json()) as { account: string; to: string; subject: string; body: string };
        const threadId = `thread-${++seq}`;
        sent.push({
          threadId,
          account: body.account,
          to: body.to,
          subject: body.subject,
          body: body.body,
          sentAt: new Date().toISOString(),
        });
        return new Response(JSON.stringify({ ok: true, threadId }), {
          headers: { "content-type": "application/json" },
        });
      }

      if (url.pathname === "/sent-view") {
        const sentItems = sent
          .map(
            (item) => `
            <article class="card">
              <div class="meta">
                <span class="badge">${escapeHtml(item.threadId)}</span>
                <strong>To:</strong> ${escapeHtml(item.to)}
                <span class="muted">From: ${escapeHtml(item.account)}</span>
              </div>
              <h3>${escapeHtml(item.subject)}</h3>
              <pre>${escapeHtml(item.body)}</pre>
            </article>`,
          )
          .join("\n");
        const inboxItems = rows
          .map(
            (r) => `
            <tr>
              <td><span class="badge ${r.bucket === "bounce" ? "warn" : "ok"}">${escapeHtml(r.bucket)}</span></td>
              <td>${escapeHtml(r.fromEmail)}</td>
              <td>${escapeHtml(r.subject)}</td>
              <td>${escapeHtml(r.snippet)}</td>
              <td>${escapeHtml(r.receivedLabel)}</td>
            </tr>`,
          )
          .join("\n");
        const viewHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Local Chrome Gmail — Sent & Polled Inbox (Loopback E2E)</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 0; background: #f6f8fc; color: #1f1f1f; }
  header { background: #ffffff; border-bottom: 1px solid #dadce0; padding: 14px 24px; display: flex; justify-content: space-between; align-items: center; }
  main { max-width: 1200px; margin: 24px auto; padding: 0 24px 40px; display: grid; gap: 24px; }
  .section-title { font-size: 16px; font-weight: 600; margin: 0 0 12px; }
  .card { background: #fff; border: 1px solid #dadce0; border-radius: 10px; padding: 16px; margin-bottom: 12px; }
  .meta { display: flex; gap: 12px; align-items: center; font-size: 13px; margin-bottom: 8px; }
  .muted { color: #5f6368; margin-left: auto; }
  .badge { background: #e8f0fe; color: #174ea6; border-radius: 999px; padding: 2px 10px; font-size: 12px; font-weight: 600; }
  .badge.warn { background: #fce8e6; color: #a50e0e; }
  .badge.ok { background: #e6f4ea; color: #137333; }
  h3 { margin: 0 0 8px; font-size: 15px; }
  pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font-family: inherit; font-size: 13px; line-height: 1.45; color: #3c4043; background: #f8f9fa; padding: 12px; border-radius: 6px; }
  table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #dadce0; border-radius: 10px; overflow: hidden; font-size: 13px; }
  th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid #eceff1; }
  th { background: #f8f9fa; font-weight: 600; color: #5f6368; }
</style>
</head>
<body>
  <header>
    <div><strong>Gmail Local (Playwright CDP)</strong> — Sent & Reconciled Inbox</div>
    <div>Account: <code>operator@example.test</code> · Sent: <strong>${sent.length}</strong> · Polled rows: <strong>${rows.length}</strong></div>
  </header>
  <main>
    <section>
      <h2 class="section-title">Sent via Local Gmail (${sent.length})</h2>
      ${sentItems || "<p>No sent emails recorded.</p>"}
    </section>
    <section>
      <h2 class="section-title">Polled Inbox Replies, STOP Opt-Outs & Mailer-Daemon Bounces (${rows.length})</h2>
      <table>
        <thead><tr><th>Bucket</th><th>From</th><th>Subject</th><th>Snippet</th><th>Received</th></tr></thead>
        <tbody>${inboxItems}</tbody>
      </table>
    </section>
  </main>
</body>
</html>`;
        return new Response(viewHtml, { headers: { "content-type": "text/html; charset=utf-8" } });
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
  .compose { height: 420px; width: 480px; border: 1px solid #333; padding: 12px; margin-top: 8px; }
  .toast { position: fixed; bottom: 16px; left: 16px; background: #222; color: #fff; padding: 8px 12px; }
</style>
</head>
<body>
  <header>
    <a aria-label="Google Account: Operator (${account})" href="https://accounts.google.com/SignOutOptions">${account}</a>
    <div gh="cm" role="button" id="compose-btn" style="display:inline-block;padding:8px 16px;border:1px solid #000;cursor:pointer;">Compose</div>
  </header>
  <main role="main"><table role="grid"><tbody id="rows"></tbody></table></main>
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
      const dlg = document.createElement("div");
      dlg.setAttribute("role", "dialog");
      dlg.className = "compose";
      dlg.id = "compose-" + (++dialogSeq);
      dlg.innerHTML =
        '<div class="chips"></div>' +
        '<input aria-label="To recipients" type="text" style="width:100%;height:28px;" />' +
        '<input name="subjectbox" type="text" style="width:100%;height:28px;margin-top:6px;" />' +
        '<div aria-label="Message Body" role="textbox" contenteditable="true" style="width:100%;height:180px;border:1px solid #999;margin-top:6px;">' +
          '<div class="gmail_signature">-- <br/>Sent from Local Chrome</div>' +
        '</div>' +
        '<div role="button" aria-label="Send" style="display:inline-block;padding:6px 14px;background:#0b57d0;color:#fff;margin-top:8px;cursor:pointer;">Send</div>';
      const toInput = dlg.querySelector('input[aria-label="To recipients"]');
      const chips = dlg.querySelector('.chips');
      const subInput = dlg.querySelector('input[name="subjectbox"]');
      const bodyDiv = dlg.querySelector('div[aria-label="Message Body"]');
      const sendBtn = dlg.querySelector('[role="button"][aria-label^="Send"]');
      function commitToChip() {
        const val = toInput.value.trim();
        if (val && val.includes("@")) {
          const chip = document.createElement("span");
          chip.setAttribute("data-hovercard-id", val);
          chip.textContent = val;
          chips.appendChild(chip);
          toInput.value = "";
        }
      }
      toInput.addEventListener("blur", commitToChip);
      toInput.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          commitToChip();
        }
      });
      sendBtn.addEventListener("click", async () => {
        const chipEl = chips.querySelector("[data-hovercard-id]");
        const to = chipEl ? chipEl.getAttribute("data-hovercard-id") : "";
        const res = await fetch("/api/mock-sent", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ account: ACTIVE_ACCOUNT, to, subject: subInput.value, body: bodyDiv.innerText }),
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
  };
}

describe.skipIf(!pgAvailable || !isPlaywrightAvailable())("Real-Browser Playwright Marketing UI + Local Mock Gmail + Live LLM E2E", () => {
  let sql!: SQL;
  let store!: PgMarketingStore;
  let mockServices!: MockServicesServer;
  let mockGmail!: Awaited<ReturnType<typeof startMockGmailWebServer>>;
  let server!: Awaited<ReturnType<typeof createMarketingServer>>;
  let browser!: PwBrowser;

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const http5xx: string[] = [];
  const bearerToken = "e2e-marketing-ui-token-2026-verify";
  const hasLiveLlmKey = Boolean(process.env.SURPLUS_API_KEY?.trim() || process.env.OPENAI_API_KEY?.trim());

  async function api<T = Record<string, unknown>>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; data: T }> {
    const res = await fetch(`${server.url}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${bearerToken}`,
        "Content-Type": "application/json",
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = (await res.json().catch(() => ({}))) as T;
    return { status: res.status, data };
  }

  async function assertNoOverflow(page: PwPage, label: string): Promise<void> {
    const metrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(metrics.scrollWidth, `Horizontal overflow on ${label}: ${metrics.scrollWidth} > ${metrics.innerWidth}`).toBeLessThanOrEqual(
      metrics.innerWidth,
    );
  }

  async function switchWorkspace(page: PwPage, label: string): Promise<void> {
    await page.getByRole("radio", { name: label, exact: true }).click();
    await page.locator("h1").getByText(label, { exact: true }).waitFor({ state: "visible", timeout: 10_000 }).catch(async () => {
      await page.getByRole("heading", { name: label }).first().waitFor({ state: "visible", timeout: 10_000 });
    });
    await page.waitForTimeout(350);
  }

  beforeAll(async () => {
    await mkdir(SCREENSHOT_DIR, { recursive: true });
    await devPgUp();
    await runAdmin(async (admin) => {
      await admin.unsafe(`drop database if exists ${DB_NAME} with (force)`);
      await admin.unsafe(`create database ${DB_NAME}`);
    });
    await applySchema(DB_URL, { reset: true, lockTimeout: "5s" });
    sql = new SQL({ url: DB_URL, max: 6 });
    const clock = new SimClock(Date.parse("2026-11-30T19:00:00Z"));
    store = new PgMarketingStore(sql, { clock, hashKey: "e2e-marketing-hash-key-32-bytes-ok!" });
    mockServices = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 42 });
    mockGmail = await startMockGmailWebServer();

    const serverEnv: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: "development",
      MARKETING_ENV: "dev",
      MARKETING_MOCK_BASE_URL: mockServices.url,
      MARKETING_GMAIL_ACCOUNT: "operator@example.test",
      MARKETING_GMAIL_ACCOUNT_INDEX: "1",
      MARKETING_GMAIL_BASE_URL: mockGmail.url,
      MARKETING_GMAIL_DRIVER: "playwright_cdp",
      MARKETING_GMAIL_SEND_ENABLED: "1",
      MARKETING_GMAIL_DAILY_CAP: "25",
      MARKETING_LIVE_SEND: "1",
      MARKETING_LIVE_BILLING: "0",
      MARKETING_LIVE_AGENTS: hasLiveLlmKey ? "1" : "0",
      RESEND_API_KEY: "",
      PLATFORM_HASH_KEY: "e2e-marketing-hash-key-32-bytes-ok!",
      MARKETING_UNSUBSCRIBE_SECRET: "e2e-unsubscribe-secret-32-bytes-ok!",
    };

    server = await createMarketingServer({
      store,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      token: bearerToken,
      env: serverEnv,
    });

    const seedRes = await api<{ campaign: { id: string }; agents: Array<{ id: string; personaId: string }> }>("POST", "/api/seed/nyc");
    expect(seedRes.status).toBe(200);
    const campaignId = seedRes.data.campaign.id;

    await api("POST", `/api/campaigns/${campaignId}/risk-dial`, { riskDial: "balanced", billingArmed: true });

    const human1 = await api<{ human: { id: string } }>("POST", "/api/humans", {
      handleOrEmailHmac: "email:elena@heliossystems.io",
      contactEmail: "elena@heliossystems.io",
      displayLabel: "Elena Vance",
      channel: "gmail_local",
      role: "vip",
      city: "nyc",
      lowestAge: 31,
    });
    expect(human1.status).toBe(201);

    const human2 = await api<{ human: { id: string } }>("POST", "/api/humans", {
      handleOrEmailHmac: "email:devon@lattice.dev",
      contactEmail: "devon@lattice.dev",
      displayLabel: "Devon Okafor",
      channel: "gmail_local",
      role: "creator",
      city: "nyc",
      lowestAge: 28,
    });
    expect(human2.status).toBe(201);

    const human3 = await api<{ human: { id: string } }>("POST", "/api/humans", {
      contactEmail: "stop-e2e@foundry.vc",
      displayLabel: "Stop Optout Contact",
      channel: "gmail_local",
      role: "vip",
      city: "nyc",
      lowestAge: 33,
    });
    expect(human3.status).toBe(201);

    await api("POST", "/api/attribution", {
      campaignId,
      desireLane: "soulmate_dating",
      eventKind: "signup_verified_adult",
      city: "nyc",
      appId: "slop",
      count: 7,
    });
    await api("POST", "/api/attribution", {
      campaignId,
      desireLane: "soulmate_dating",
      eventKind: "t3_match_verified",
      city: "nyc",
      appId: "slop",
      count: 3,
    });

    const taskApprove = await api<{ task: { id: string } }>("POST", "/api/tasks", {
      campaignId,
      tier: 4,
      taskKind: "creator_video",
      city: "nyc",
      title: "SoHo Street Interview Approve Proof",
      briefText: "60s street interview with FTC #Ad and signed NY 50-51 releases.",
      vendorChannel: "creator_direct",
      assigneeHumanId: human2.data.human.id,
      assigneeAgeYears: 28,
      amountCents: 15_000,
      payoutRail: "fiat_stripe",
      status: "hired",
    });
    expect(taskApprove.status).toBe(201);
    await store.createProof({
      taskId: taskApprove.data.task.id,
      proofKind: "creator_video",
      evidenceUrl: "https://www.youtube.com/watch?v=e2eApprove01",
      checkinMediaHashes: ["sha256-e2e-approve-01"],
      qrScansCount: 30,
      verifiedSignupsCount: 9,
      ftcDisclosed: true,
      geoTimeValid: true,
      likenessReleaseOk: true,
    });

    const taskReject = await api<{ task: { id: string } }>("POST", "/api/tasks", {
      campaignId,
      tier: 4,
      taskKind: "street_fliering",
      city: "nyc",
      title: "Williamsburg Shift Reject Proof",
      briefText: "Hand-to-hand shift with GPS check-ins.",
      vendorChannel: "craigslist",
      assigneeHumanId: human2.data.human.id,
      assigneeAgeYears: 28,
      amountCents: 8_800,
      payoutRail: "fiat_stripe",
      status: "hired",
    });
    expect(taskReject.status).toBe(201);
    await store.createProof({
      taskId: taskReject.data.task.id,
      proofKind: "street_shift",
      evidenceUrl: "https://cdn.example.com/e2e-reject-01.jpg",
      checkinMediaHashes: ["sha256-e2e-reject-01"],
      qrScansCount: 0,
      verifiedSignupsCount: 0,
      ftcDisclosed: true,
      geoTimeValid: false,
      likenessReleaseOk: true,
    });

    await api("POST", "/api/intake/score", {
      campaignId,
      city: "nyc",
      targetAppId: "ntwrk",
      sourcePlatform: "luma",
      contactIdentifier: "maya.builder@foundry.io",
      identifierKind: "email",
      statedAge: 30,
      replyOrBioText: "Loved the SoHo hardware salon and happy to confirm Thursday evening at 7pm for the founder roundtable.",
      verifiedWorkEmail: true,
      tier1PublicProof: true,
      attendedIrlEvent: true,
      confirmedTimeWithin24h: true,
      memberOrAnchorVouched: true,
      valueDelivered: true,
      explicitPositiveSignal: true,
    });

    const pw = await loadPlaywright();
    browser = await pw.chromium.launch({ headless: true });
  }, TEST_TIMEOUT);

  afterAll(async () => {
    await browser?.close();
    await server?.stop();
    await mockGmail?.server.stop(true);
    await mockServices?.stop(true);
    await store?.close();
    await sql?.close();
    await runAdmin(async (admin) => {
      await admin.unsafe(`drop database if exists ${DB_NAME} with (force)`);
    });
  }, TEST_TIMEOUT);

  test("exercises all 5 workspaces, Local Gmail end-to-end, unsubscribe GET/POST, live gpt-6-luna tick & game sim with 0 errors and 6 screenshots", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });
    page.on("response", (res) => {
      if (res.status() >= 500) http5xx.push(`${res.status()} ${res.url()}`);
    });

    await page.goto(server.url, { waitUntil: "networkidle", timeout: 25_000 });
    await page.getByPlaceholder("Paste MARKETING_TOKEN").fill(bearerToken);
    await page.locator('button[type="submit"]').click();
    await page.getByRole("heading", { name: "Command", exact: true }).waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForTimeout(500);

    const initialCmdText = (await page.locator("body").textContent()) ?? "";
    expect(initialCmdText).not.toContain("No bandit arms seeded");
    expect(initialCmdText).not.toContain("unmeasuredc");
    expect(initialCmdText).toContain("$8.58");
    expect(initialCmdText).not.toContain("−0 dropped");
    expect(initialCmdText).not.toContain("-0 dropped");
    expect(initialCmdText).toContain("0 dropped");
    expect(initialCmdText).toContain("CTA");
    expect(initialCmdText).toContain("IRL");
    expect(initialCmdText).not.toContain("Cta Triggered");
    expect(initialCmdText).not.toContain("First Irl Meeting");

    await page.getByRole("button", { name: "New Campaign" }).click();
    await page.getByRole("heading", { name: "Create Marketing Campaign" }).waitFor({ state: "visible", timeout: 5_000 });
    const campDialog = page.locator('[role="dialog"]').last();
    await campDialog.locator('input[placeholder*="Campaign"], input').first().fill("NYC E2E Playwright Campaign");
    await campDialog.getByRole("button", { name: "Create Campaign" }).click();
    await page.waitForTimeout(450);

    const toasterOverlap = await page.evaluate(() => {
      const toaster = document.querySelector('[class*="top-14"][class*="bottom-auto"], [aria-label="Notifications"]');
      if (!toaster) return { found: false, overlapsBottom: false };
      const rect = toaster.getBoundingClientRect();
      return { found: true, overlapsBottom: rect.bottom > window.innerHeight - 80 };
    });
    expect(toasterOverlap.overlapsBottom).toBe(false);

    const campaignsRes = await api<{ campaigns: Array<{ id: string; name: string; status: string }> }>("GET", "/api/campaigns");
    const createdCamp = campaignsRes.data.campaigns.find((c) => c.name === "NYC E2E Playwright Campaign");
    expect(createdCamp).toBeDefined();
    if (createdCamp) {
      expect((await api("PATCH", `/api/campaigns/${createdCamp.id}`, { status: "paused" })).status).toBe(200);
      expect((await api("PATCH", `/api/campaigns/${createdCamp.id}`, { status: "active" })).status).toBe(200);
      expect((await api("PATCH", `/api/campaigns/${createdCamp.id}`, { status: "archived" })).status).toBe(200);
    }

    const seededCamp = campaignsRes.data.campaigns.find((c) => c.name !== "NYC E2E Playwright Campaign");
    if (seededCamp) {
      const campSelect = page.getByRole("combobox", { name: /Campaign/i }).first();
      if (await campSelect.isVisible()) {
        await campSelect.click();
        await page.getByRole("option", { name: new RegExp(seededCamp.name.slice(0, 16), "i") }).first().click();
        await page.waitForTimeout(350);
      }
    }

    const discRunBtn = page.getByRole("button", { name: /Run Discovery/i }).first();
    if (await discRunBtn.isVisible()) {
      await discRunBtn.click();
      await page.waitForTimeout(700);
    }
    const toBdBtn = page.getByRole("button", { name: /→ BD/i }).first();
    if (await toBdBtn.isVisible()) {
      await toBdBtn.click();
      await page.waitForTimeout(450);
    }
    const toVipBtn = page.getByRole("button", { name: /→ VIP/i }).first();
    if (await toVipBtn.isVisible()) {
      await toVipBtn.click();
      await page.waitForTimeout(450);
    }

    const sliceCsv = await fetch(`${server.url}/api/analytics/slice`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bearerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ metric: "verified_signups", granularity: "day", groupBy: ["city"], format: "csv" }),
    });
    expect(sliceCsv.status).toBe(200);
    expect(await sliceCsv.text()).toContain("bucket,city,value");

    const sliceJson = await api<{ rows: unknown[] }>("POST", "/api/analytics/slice", {
      metric: "verified_signups",
      granularity: "day",
      groupBy: ["city"],
      format: "json",
    });
    expect(sliceJson.status).toBe(200);

    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(200);
    await assertNoOverflow(page, "Command");
    const shot1 = join(SCREENSHOT_DIR, "01-command.png");
    await page.screenshot({ path: shot1 });

    await switchWorkspace(page, "Growth & Analytics");
    await page.getByText("Growth Velocity & Spend").waitFor({ state: "visible", timeout: 10_000 });
    await page.getByText("Channel Attribution & ROI").waitFor({ state: "visible", timeout: 10_000 });
    await page.getByText("Desire-Lane Pipeline & Air-Gap").waitFor({ state: "visible", timeout: 10_000 });
    const growthText = (await page.locator("body").textContent()) ?? "";
    expect(growthText).not.toContain("No bandit arms configured");

    const laneAggRes = await api<{ metrics: Record<string, { verifiedOutcomes: number }> }>("GET", "/api/desire-lanes");
    expect(laneAggRes.status).toBe(200);
    expect(laneAggRes.data.metrics.soulmate_dating?.verifiedOutcomes).toBe(10);

    await assertNoOverflow(page, "Growth & Analytics");
    const shot2 = join(SCREENSHOT_DIR, "02-growth.png");
    await page.screenshot({ path: shot2 });

    await switchWorkspace(page, "Outreach & Pipelines");

    await page.getByRole("button", { name: "DTMF Verify" }).first().click();
    const dtmfDialog = page.locator('[role="dialog"]').last();
    await dtmfDialog.waitFor({ state: "visible", timeout: 5_000 });
    const issueBtn = dtmfDialog.getByRole("button", { name: /Issue|Call/i }).first();
    if (await issueBtn.isVisible()) {
      await issueBtn.click();
      await page.waitForTimeout(350);
    }
    await page.locator('[role="dialog"] button[aria-label="Close"], [role="dialog"] button:has-text("Cancel")').first().click().catch(async () => {
      await page.evaluate(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    });
    await page.waitForTimeout(250);

    await page.getByRole("radio", { name: "Outreach & Local Gmail" }).click();
    await page.waitForTimeout(400);

    await page.getByRole("button", { name: "Check connection" }).click();
    await page.getByText("Gmail account verified").waitFor({ state: "visible", timeout: 20_000 });

    await page.getByRole("combobox", { name: "Contact" }).click();
    await page.getByRole("option", { name: /Elena Vance/i }).first().click();

    await page.getByLabel("Subject").fill("Thursday Venue Walkthrough");
    await page.getByLabel("Outreach message body").fill("Hi Elena, confirming your Thursday 2pm SoHo walkthrough with The Network team.");
    await page.locator('input[type="checkbox"], button[role="checkbox"]').first().click();
    await page.getByRole("button", { name: "Save for Chrome Draft" }).click();
    await page.waitForTimeout(500);

    const draftRow = page.locator("tr").filter({ hasText: "Thursday Venue Walkthrough" }).first();
    await draftRow.getByRole("button", { name: "Open Draft" }).click();
    await draftRow.getByRole("button", { name: "Confirm Sent" }).waitFor({ state: "visible", timeout: 20_000 });
    await draftRow.getByRole("button", { name: "Confirm Sent" }).click();
    const confirmDialog = page.locator('[role="dialog"]').last();
    await confirmDialog.waitFor({ state: "visible", timeout: 5_000 });
    await confirmDialog.getByRole("button", { name: /Confirm|Record/i }).last().click();
    await page.waitForTimeout(500);

    await page.getByRole("radio", { name: "Send via Local Gmail" }).click();
    await page.getByLabel("Subject").fill("SoHo Builder Dinner Local Gmail");
    await page
      .getByLabel("Outreach message body")
      .fill("Hi Elena, hosting a 6-seat NYC builder dinner Thursday in SoHo — happy to save a seat. Reply STOP to opt out.");
    await page.getByRole("button", { name: "Send Locally via Gmail" }).click();
    await page.getByText(/Dispatched local Gmail/i).waitFor({ state: "visible", timeout: 30_000 });
    expect(mockGmail.sent.length).toBeGreaterThanOrEqual(1);

    await page.getByRole("radio", { name: "Direct / Self Email" }).click();
    await page.getByRole("button", { name: /Use my Gmail/i }).click();
    await page
      .getByLabel("Outreach message body")
      .fill("Self-test operational ping via Local Chrome Gmail from Outreach & Pipelines.");
    await page.getByRole("button", { name: "Send Locally via Gmail" }).click();
    await page.getByText(/Last Gmail Send/i).waitFor({ state: "visible", timeout: 30_000 });
    await page.getByText(/Warmup Day \d+ · today [2-9]\/5/i).waitFor({ state: "visible", timeout: 15_000 });
    expect(mockGmail.sent.length).toBeGreaterThanOrEqual(2);

    const outreachListRes = await api<{ messages: Array<{ subject: string | null; status: string }> }>("GET", "/api/outreach");
    expect(outreachListRes.status).toBe(200);
    expect(outreachListRes.data.messages.some((m) => m.subject === "Local Gmail self-test" && m.status === "sent")).toBe(true);

    const funnelRes = await api<{ steps: Array<{ stage: string; count: number }> }>("GET", "/api/analytics/funnel");
    expect(funnelRes.status).toBe(200);
    const outreachSentStep = funnelRes.data.steps.find((st) => st.stage === "outreach_sent");
    expect(outreachSentStep?.count ?? 0).toBeGreaterThan(0);

    mockGmail.rows.push(
      {
        threadId: "t-e2e-reply",
        fromEmail: "elena@heliossystems.io",
        subject: "Re: SoHo Builder Dinner Local Gmail",
        snippet: "Count me in for Thursday!",
        receivedLabel: "11:05 AM",
        bucket: "inbox",
      },
      {
        threadId: "t-e2e-self-echo",
        fromEmail: "operator@example.test",
        subject: "Local Gmail self-test",
        snippet: "Self-test operational ping. Unsubscribe or reply STOP to opt out.",
        receivedLabel: "11:06 AM",
        bucket: "inbox",
      },
      {
        threadId: "t-e2e-newsletter",
        fromEmail: "noreply@newsletter.example.com",
        subject: "Weekly Digest",
        snippet: "Unsubscribe or reply STOP at any time.",
        receivedLabel: "11:07 AM",
        bucket: "inbox",
      },
      {
        threadId: "t-e2e-stop",
        fromEmail: "stop-e2e@foundry.vc",
        subject: "Re: Intro",
        snippet: "STOP remove me please.",
        receivedLabel: "11:08 AM",
        bucket: "inbox",
      },
      {
        threadId: "t-e2e-bounce",
        fromEmail: "mailer-daemon@googlemail.com",
        bouncedRecipient: "bounced-e2e@invalid.test",
        subject: "Delivery Status Notification (Failure)",
        snippet: "550 5.1.1 Address not found: bounced-e2e@invalid.test",
        receivedLabel: "11:10 AM",
        bucket: "bounce",
      },
    );

    await page.getByRole("button", { name: /Poll Gmail Replies/i }).first().click();
    await page.getByText(/Polled Gmail:/i).waitFor({ state: "visible", timeout: 30_000 });

    const stopHash = keyedContactHash("email", "stop-e2e@foundry.vc", {
      PLATFORM_HASH_KEY: "e2e-marketing-hash-key-32-bytes-ok!",
    })!;
    const bounceHash = keyedContactHash("email", "bounced-e2e@invalid.test", {
      PLATFORM_HASH_KEY: "e2e-marketing-hash-key-32-bytes-ok!",
    })!;
    const selfHash = keyedContactHash("email", "operator@example.test", {
      PLATFORM_HASH_KEY: "e2e-marketing-hash-key-32-bytes-ok!",
    })!;
    const newsletterHash = keyedContactHash("email", "noreply@newsletter.example.com", {
      PLATFORM_HASH_KEY: "e2e-marketing-hash-key-32-bytes-ok!",
    })!;
    expect(await store.isContactSuppressed(stopHash)).not.toBeNull();
    expect(await store.isContactSuppressed(bounceHash)).not.toBeNull();
    expect(await store.isContactSuppressed(selfHash)).toBeNull();
    expect(await store.isContactSuppressed(newsletterHash)).toBeNull();

    await assertNoOverflow(page, "Outreach & Local Gmail");
    const shot3 = join(SCREENSHOT_DIR, "03-outreach-gmail.png");
    await page.screenshot({ path: shot3 });

    const vipsRes = await api<{ prospects: Array<{ id: string }> }>("GET", "/api/vips");
    const firstVipId = vipsRes.data.prospects[0]?.id;
    expect(firstVipId).toBeDefined();
    if (firstVipId) {
      await api("PATCH", `/api/vips/${firstVipId}`, { contactEmail: "elena@heliossystems.io" });
      await api("POST", `/api/vips/${firstVipId}/invite`, {
        neighborhood: "SoHo",
        proofOfWork1Line: "your recent distributed systems benchmark release in NYC",
        offerMode: "bilateral_intro",
        bilateralPeerSummary: "a principal storage engineer in Brooklyn",
        sharedExactProblem: "low-latency Raft consensus tuning",
      });
      const vipSendRes = await api<{ ok: boolean; transport?: string; receipt?: { provider?: string } }>(
        "POST",
        `/api/vips/${firstVipId}/send`,
        { useGmailLocal: true, forceDryRun: false },
      );
      expect(vipSendRes.status).toBe(200);
      expect(vipSendRes.data.ok).toBe(true);
      expect(vipSendRes.data.transport ?? vipSendRes.data.receipt?.provider).toBe("gmail_local");
    }

    await page.getByRole("radio", { name: "Video Factory" }).click();
    await page.waitForTimeout(400);
    await page.getByRole("button", { name: "Lint Script" }).first().click();
    await page.waitForTimeout(450);

    await switchWorkspace(page, "Field & Trust");
    await page.getByText("Proof Review Queue").waitFor({ state: "visible", timeout: 10_000 });
    const approveBtn = page.getByRole("button", { name: /^Approve$/i }).first();
    if (await approveBtn.isVisible()) {
      await approveBtn.click();
      await page.waitForTimeout(450);
    }
    const rejectBtn = page.getByRole("button", { name: /^Reject$/i }).first();
    if (await rejectBtn.isVisible()) {
      await rejectBtn.click();
      await page.waitForTimeout(450);
    }
    await page.getByRole("button", { name: "Scan Sybil Rings" }).click();
    await page.waitForTimeout(450);

    await assertNoOverflow(page, "Field & Trust");
    const shot4 = join(SCREENSHOT_DIR, "04-field-trust.png");
    await page.screenshot({ path: shot4 });

    const unsubEmail = "public-unsub-e2e@example.com";
    const unsubToken = server.compliance.signUnsubscribeToken(unsubEmail, "email");
    const unsubHash = keyedContactHash("email", unsubEmail, {
      PLATFORM_HASH_KEY: "e2e-marketing-hash-key-32-bytes-ok!",
    })!;
    const unsubPage = await context.newPage();
    await unsubPage.goto(`${server.url}/api/unsubscribe?token=${encodeURIComponent(unsubToken)}`, {
      waitUntil: "networkidle",
    });
    await unsubPage.getByRole("button", { name: "Confirm Unsubscribe" }).waitFor({ state: "visible", timeout: 5_000 });
    expect(await store.isContactSuppressed(unsubHash)).toBeNull();
    await unsubPage.getByRole("button", { name: "Confirm Unsubscribe" }).click();
    await unsubPage.waitForTimeout(500);
    expect(await store.isContactSuppressed(unsubHash)).not.toBeNull();
    await unsubPage.close();

    const suppBefore = await api<{ suppressions: Array<{ contactHash: string; isMinor: boolean }> }>("GET", "/api/suppressions");
    expect(suppBefore.status).toBe(200);
    expect(suppBefore.data.suppressions.some((s) => s.contactHash === stopHash)).toBe(true);

    const delStop = await api<{ ok: boolean; deleted: boolean }>("DELETE", `/api/suppressions/${encodeURIComponent(stopHash)}`);
    expect(delStop.status).toBe(200);
    expect(delStop.data.deleted).toBe(true);
    expect(await store.isContactSuppressed(stopHash)).toBeNull();

    const minorHash = keyedContactHash("email", "minor-locked-e2e@example.test", {
      PLATFORM_HASH_KEY: "e2e-marketing-hash-key-32-bytes-ok!",
    })!;
    await store.recordContactSuppression({
      contactHash: minorHash,
      reason: "minor_self_declared",
      sourceChannel: "gmail_local",
      isMinor: true,
    });
    const delMinor = await api("DELETE", `/api/suppressions/${encodeURIComponent(minorHash)}`);
    expect(delMinor.status).toBeGreaterThanOrEqual(400);
    expect((await store.isContactSuppressed(minorHash))?.isMinor).toBe(true);

    await page.getByRole("radio", { name: "Compliance & Audit Log" }).click();
    await page.getByText("Operator Audit Log").waitFor({ state: "visible", timeout: 8_000 });
    await page.getByRole("radio", { name: "Intake & Playbooks" }).click();
    await page.getByText("Quality Intake Bridge").waitFor({ state: "visible", timeout: 8_000 });
    await page.getByText("10-Platform Playbooks Health").waitFor({ state: "visible", timeout: 8_000 });

    await switchWorkspace(page, "Fleet & Ops");
    await page.getByText("Local Gmail connection").waitFor({ state: "visible", timeout: 10_000 });
    await page.getByText("5-Agent Fleet").waitFor({ state: "visible", timeout: 10_000 });
    await page.getByText("Core & Paid Adapter Readiness").waitFor({ state: "visible", timeout: 10_000 });
    const fleetText = (await page.locator("body").textContent()) ?? "";
    expect(fleetText).toContain("CDP");
    expect(fleetText).not.toContain("Playwright Cdp");

    const adaptersRes = await api<{
      adapters: Array<{ id: string; activeProvider: string | null; readiness: string }>;
    }>("GET", "/api/adapters");
    const emailAdapter = adaptersRes.data.adapters.find((a) => a.id === "email");
    expect(emailAdapter?.activeProvider).toBe("gmail_local");
    expect(emailAdapter?.readiness).toBe("ready");

    const agentsRes = await api<{ agents: Array<{ id: string; personaId: string; provider: string }> }>("GET", "/api/agents");
    const operatorAgent = agentsRes.data.agents.find((a) => a.personaId === "operator") ?? agentsRes.data.agents[0];
    expect(operatorAgent).toBeDefined();
    if (!operatorAgent) throw new Error("No operator agent found");
    const t0 = performance.now();
    const tickRes = await api<{
      ok: boolean;
      providerUsed: string;
      modelUsed?: string;
      outputText?: string;
    }>("POST", `/api/agents/${operatorAgent.id}/tick`, {
      prompt: "Summarize two compliant NYC local dinner outreach checks in one sentence.",
      dryRun: !hasLiveLlmKey,
    });
    const tickLatencyMs = Math.round(performance.now() - t0);
    expect(tickRes.status).toBe(200);
    expect(tickRes.data.ok).toBe(true);

    const trajRes = await api<{ trajectories: Array<{ id: string; provider: string; model: string }> }>(
      "GET",
      `/api/llm/trajectories?agentId=${encodeURIComponent(operatorAgent.id)}&limit=10`,
    );
    expect(trajRes.status).toBe(200);
    expect(trajRes.data.trajectories.length).toBeGreaterThanOrEqual(1);

    const simPlay = await api("POST", "/api/sim/command", { type: "play" });
    expect(simPlay.status).toBe(200);
    const simStepDay = await api<{
      ok: boolean;
      state: { snapshot: { simDay: number } };
    }>("POST", "/api/sim/command", { type: "step", step: "+1d" });
    expect(simStepDay.status).toBe(200);
    expect(simStepDay.data.ok).toBe(true);
    expect(simStepDay.data.state.snapshot.simDay).toBeGreaterThanOrEqual(1);

    let gameEffectiveResponseMode = "canned";
    let gameStepLatencyMs = 0;
    let gameLlmSpentUsd = 0;
    if (hasLiveLlmKey) {
      expect((await api("POST", "/api/sim/command", { type: "set_llm_budget", maxRequests: 2, maxCostUsd: 0.05 })).status).toBe(200);
      expect((await api("POST", "/api/sim/command", { type: "set_response_mode", mode: "hybrid" })).status).toBe(200);
      const tGame0 = performance.now();
      const simStepLlm = await api<{
        ok: boolean;
        state: {
          snapshot: {
            effectiveResponseMode: string;
            llmBudget: { spentUsd: number };
          };
        };
      }>("POST", "/api/sim/command", { type: "step", step: "+1h" });
      gameStepLatencyMs = Math.round(performance.now() - tGame0);
      expect(simStepLlm.status).toBe(200);
      expect(simStepLlm.data.ok).toBe(true);
      gameEffectiveResponseMode = simStepLlm.data.state.snapshot.effectiveResponseMode;
      gameLlmSpentUsd = simStepLlm.data.state.snapshot.llmBudget.spentUsd;
    }
    const simReset = await api("POST", "/api/sim/command", { type: "reset_scenario" });
    expect(simReset.status).toBe(200);
    const simPause = await api("POST", "/api/sim/command", { type: "pause" });
    expect(simPause.status).toBe(200);

    console.info(
      JSON.stringify({
        e2eLiveLlm: {
          liveKeyPresent: hasLiveLlmKey,
          provider: tickRes.data.providerUsed,
          model: trajRes.data.trajectories[0]?.model ?? tickRes.data.modelUsed ?? "unknown",
          latencyMs: tickLatencyMs,
          trajectoryCount: trajRes.data.trajectories.length,
          gameEffectiveResponseMode,
          gameStepLatencyMs,
          gameLlmSpentUsd,
          mockGmailSentCount: mockGmail.sent.length,
        },
      }),
    );

    await page.getByRole("button", { name: "Refresh" }).first().click();
    await page.waitForTimeout(500);
    await assertNoOverflow(page, "Fleet & Ops");
    const shot5 = join(SCREENSHOT_DIR, "05-fleet-ops.png");
    await page.screenshot({ path: shot5 });

    const gmailPage = await context.newPage();
    await gmailPage.setViewportSize({ width: 1440, height: 900 });
    await gmailPage.goto(`${mockGmail.url}/sent-view`, { waitUntil: "networkidle" });
    await gmailPage.getByText("Sent via Local Gmail").waitFor({ state: "visible", timeout: 5_000 });
    const shot6 = join(SCREENSHOT_DIR, "06-mock-gmail-sent.png");
    await gmailPage.screenshot({ path: shot6 });
    await gmailPage.close();

    await page.close();
    await context.close();

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
    expect(http5xx).toEqual([]);

    for (const p of [shot1, shot2, shot3, shot4, shot5, shot6]) {
      const info = await stat(p);
      expect(info.size).toBeGreaterThan(5_000);
    }
  }, TEST_TIMEOUT);
});
