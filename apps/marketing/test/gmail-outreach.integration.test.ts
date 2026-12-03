import { existsSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import { findExecutable } from "../../../packages/core/src/runtime/process.ts";
import { applySchema, DEV_PG_PORT, devPgUp } from "../../../packages/db/dev-pg.ts";
import { GmailComposeNotStarted, type GmailDraft } from "../src/adapters/gmail-draft.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore, PgMarketingStore } from "../src/store.ts";

const sender = "operator@example.test";
const recipient = "coordinator@example.test";
const subject = "Your venue walkthrough";
const bodyText = "We confirmed your walkthrough for Thursday afternoon.";
const campaignId = "walkthrough";
const agentId = "operator-agent";
const humanId = "venue-coordinator";
const contact = {
  id: humanId,
  handleOrEmailHmac: "venue-contact",
  channel: "email",
  role: "creator",
  displayLabel: "Venue coordinator",
  contactEmail: recipient,
  lowestAge: 31,
} as const;
const reviewRequest = {
  campaignId, agentId, humanId, channel: "email", subject, bodyText,
  delivery: "gmail_review", expectedEmail: true, expectedRecipient: recipient,
};

describe("marketingPolicy.md — An operator can review an expected operational email in local Gmail", () => {
  let clock: SimClock;
  const browser = vi.fn<(draft: GmailDraft) => Promise<void>>();
  let store: MemoryMarketingStore;
  let server: Awaited<ReturnType<typeof createMarketingServer>>;

  function start(account: string | undefined) {
    return createMarketingServer({
      store, clock, port: 0, hostname: "127.0.0.1",
      env: { MARKETING_ENV: "dev", MARKETING_GMAIL_ACCOUNT: account },
      openGmailDraft: browser,
    });
  }

  beforeEach(async () => {
    browser.mockReset().mockResolvedValue(undefined);
    clock = new SimClock(Date.parse("2026-11-27T17:00:00Z"));
    store = new MemoryMarketingStore({ clock });
    await store.createCampaign({ id: campaignId, slug: campaignId, name: "Walkthroughs", appId: "ntwrk", status: "active" });
    await store.upsertAgent({ id: agentId, personaId: "operator", displayName: "Operator", appId: "ntwrk", provider: "surplus" });
    await store.upsertHuman(contact);
    server = await start(sender);
  });

  afterEach(async () => {
    await server.stop();
  });

  function api(path: string, body?: unknown, auth = true) {
    return fetch(server.url + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(auth ? { Authorization: `Bearer ${server.token}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function queueDraft() {
    const response = await api("/api/outreach", reviewRequest);
    expect(response.status).toBe(201);
    const [row] = await store.listOutreachMessages({ humanId });
    expect(row?.status).toBe("gmail_pending");
    if (!row) throw new Error("Missing outreach record");
    return `/api/outreach/${encodeURIComponent(row.id)}/gmail-draft`;
  }

  async function assertStatus(status: string) {
    expect(await (await api("/api/outreach")).json()).toMatchObject({ messages: [{ status }] });
  }

  async function assertAccounting(sent: number) {
    expect(await store.getHuman(humanId)).toMatchObject({ dailySendsToday: sent });
    expect(await store.getCampaignStopStats(campaignId)).toMatchObject({ contactedHumans: sent });
    expect(await store.getContactTouchpointStats(contact.handleOrEmailHmac, clock.now())).toMatchObject({
      opTouchesToday: sent, coldTouches30d: 0,
    });
  }

  test("requires an authenticated operator and configured account", async () => {
    expect((await api("/api/outreach", undefined, false)).status).toBe(401);
    expect(await (await api("/api/outreach")).json()).toMatchObject({ gmailDraftsEnabled: true });
    const path = await queueDraft();
    expect((await api(path, {}, false)).status).toBe(401);
    const crossOrigin = await fetch(server.url + path, {
      method: "POST",
      headers: { Authorization: `Bearer ${server.token}`, Origin: "https://remote.example.test", "Content-Type": "application/json" },
      body: "{}",
    });
    expect(crossOrigin.ok).toBe(false);
    expect(browser).not.toHaveBeenCalled();
    await server.stop();
    server = await start(undefined);
    expect(await (await api("/api/outreach")).json()).toMatchObject({ gmailDraftsEnabled: false });
    expect((await api(path, {})).ok).toBe(false);
    expect(browser).not.toHaveBeenCalled();
  });

  test("keeps review records out of batch dispatch and opens the stored message once", async () => {
    const path = await queueDraft();
    const dispatch = await api("/api/outreach/dispatch", { campaignId, dryRun: true });
    expect(await dispatch.json()).toMatchObject({ sent: 0, dryRun: 0 });
    await assertStatus("gmail_pending");
    expect(browser).not.toHaveBeenCalled();

    const release = Promise.withResolvers<void>();
    browser.mockImplementationOnce(() => release.promise);
    const opened = api(path, {});
    try {
      await vi.waitFor(() => expect(browser).toHaveBeenCalledTimes(1));
      await assertStatus("gmail_opening");
      await api(path, {});
      expect(browser).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      await opened;
    }

    expect(browser).toHaveBeenCalledWith({ account: sender, to: recipient, subject, text: bodyText });
    await assertStatus("gmail_review");
    await api(path, {});
    expect(browser).toHaveBeenCalledTimes(1);
    await assertAccounting(0);
  });

  test("records the operator's sent confirmation and exactly one operational touch", async () => {
    const path = await queueDraft();
    const finish = `${path}/finish`;
    expect((await api(finish, { outcome: "sent", confirmed: true })).ok).toBe(false);
    expect((await api(path, {})).ok).toBe(true);
    expect((await api(finish, { outcome: "sent", confirmed: false })).ok).toBe(false);
    await assertAccounting(0);

    const results = await Promise.all([
      api(finish, { outcome: "sent", confirmed: true }),
      api(finish, { outcome: "sent", confirmed: true }),
    ]);
    expect(results.some(result => result.ok)).toBe(true);
    await assertStatus("sent");
    await assertAccounting(1);
    expect(browser).toHaveBeenCalledTimes(1);
  });

  test("discarding a reviewed draft never counts as sending", async () => {
    const path = await queueDraft();
    await api(path, {});
    expect((await api(`${path}/finish`, { confirmed: true, outcome: "discarded" })).ok).toBe(true);
    await api(`${path}/finish`, { confirmed: true, outcome: "sent" });
    await api(path, {});
    await assertStatus("gmail_discarded");
    await assertAccounting(0);
    expect(browser).toHaveBeenCalledTimes(1);
  });

  test("an existing campaign email stays on its normal dispatch path", async () => {
    const response = await api("/api/outreach", { campaignId, agentId, humanId, channel: "email", subject, bodyText });
    expect(response.status).toBe(201);
    const [row] = await store.listOutreachMessages({ humanId });
    expect(row?.status).toBe("queued");
    if (!row) throw new Error("Missing outbound email");
    expect((await api(`/api/outreach/${row.id}/gmail-draft`, {})).ok).toBe(false);
    const dispatched = await api("/api/outreach/dispatch", { campaignId, dryRun: true });
    expect(await dispatched.json()).toMatchObject({ sent: 0, dryRun: 1 });
    expect(browser).not.toHaveBeenCalled();
  });

  test.each([
    { expectedEmail: false }, { expectedEmail: undefined }, { channel: "linkedin" },
    { subject: undefined }, { direction: "inbound" }, { expectedRecipient: "other@example.test" },
  ])("rejects invalid Gmail handoffs before queueing, including %j", async (change) => {
    const result = await api("/api/outreach", { ...reviewRequest, ...change });
    expect(result.status).toBeGreaterThanOrEqual(400);
    expect(result.status).toBeLessThan(500);
    expect(await store.listOutreachMessages({ humanId })).toEqual([]);
    expect(browser).not.toHaveBeenCalled();
  });

  test("rejects a contact address embedded in the email subject before composing", async () => {
    const response = await api("/api/outreach", { ...reviewRequest, subject: "Contact third-party@example.test" });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ message: { status: "blocked_policy", leakCheckPass: false } });
    expect(browser).not.toHaveBeenCalled();
    await assertAccounting(0);
  });

  test("rechecks the attested address before opening", async () => {
    const path = await queueDraft();
    await store.upsertHuman({ ...contact, contactEmail: "successor@example.test" });
    expect((await api(path, {})).ok).toBe(false);
    expect(browser).not.toHaveBeenCalled();
    await assertAccounting(0);
  });

  test("allows retry after Browser Use establishes that compose did not start", async () => {
    const path = await queueDraft();
    browser.mockRejectedValueOnce(new GmailComposeNotStarted("The signed-in Gmail account did not match."));
    expect((await api(path, {})).ok).toBe(false);
    await assertStatus("gmail_pending");
    await assertAccounting(0);
    expect((await api(path, {})).ok).toBe(true);
    await assertStatus("gmail_review");
    expect(browser).toHaveBeenCalledTimes(2);
  });

  test("rechecks email suppression added after scheduling", async () => {
    const path = await queueDraft();
    expect((await api("/api/suppressions", { email: recipient, reason: "stop" })).ok).toBe(true);
    expect((await api(path, {})).ok).toBe(false);
    await assertStatus("blocked_stop");
    expect(browser).not.toHaveBeenCalled();
    await assertAccounting(0);
  });

  test.each(["stop", "address", "lockdown"])("keeps a %s change during compose after browser completion", async (change) => {
    const path = await queueDraft();
    const release = Promise.withResolvers<void>();
    browser.mockImplementationOnce(() => release.promise);
    const opened = api(path, {});
    try {
      await vi.waitFor(() => expect(browser).toHaveBeenCalledTimes(1));
      if (change === "stop") {
        expect((await api(`/api/humans/${humanId}/stop`, { reason: "operator_stop" })).ok).toBe(true);
      } else if (change === "address") {
        await store.upsertHuman({ ...contact, contactEmail: "successor@example.test" });
      } else {
        await store.updateCampaign(campaignId, { riskDial: "lockdown" });
      }
    } finally {
      release.resolve();
      await opened;
    }
    await assertStatus(change === "stop" ? "blocked_stop" : "blocked_policy");
    await api(`${path}/finish`, { confirmed: true, outcome: "sent" });
    await assertAccounting(0);
  });

  test.each(["gmail_pending", "gmail_uncertain"])("discards only the operator's selected %s state", async (expectedStatus) => {
    const path = await queueDraft();
    if (expectedStatus === "gmail_uncertain") {
      browser.mockRejectedValueOnce(new Error("partial compose"));
      await api(path, {});
    }
    const finish = `${path}/finish`;
    const discarded = { confirmed: true, outcome: "discarded" };
    expect((await api(finish, discarded)).ok).toBe(false);
    const staleStatus = expectedStatus === "gmail_pending" ? "gmail_uncertain" : "gmail_pending";
    expect((await api(finish, { ...discarded, expectedStatus: staleStatus })).ok).toBe(false);
    await assertStatus(expectedStatus);
    expect((await api(finish, { ...discarded, expectedStatus })).ok).toBe(true);
    await assertStatus("gmail_discarded");
    await assertAccounting(0);
  });

  test("recovers an abandoned opening after the five-minute window and operator confirmation", async () => {
    const path = await queueDraft();
    const [row] = await store.listOutreachMessages({ humanId });
    if (!row) throw new Error("Missing review record");
    await store.transitionGmailDraft(row.id, "gmail_pending", "gmail_opening");
    await server.stop();
    server = await start(sender);
    expect((await api(`${path}/reset`, { discarded: true })).ok).toBe(false);
    clock.advance(5 * 60_000 + 1);
    expect((await api(`${path}/reset`, { discarded: false })).ok).toBe(false);
    expect((await api(`${path}/reset`, { discarded: true })).ok).toBe(true);
    await assertStatus("gmail_pending");
    await assertAccounting(0);
    expect(browser).not.toHaveBeenCalled();
  });

  test("a late browser success cannot finish a newer opening", async () => {
    const path = await queueDraft();
    const release = Promise.withResolvers<void>();
    browser.mockImplementationOnce(() => release.promise);
    const opened = api(path, {});
    const originalServer = server;
    try {
      await vi.waitFor(() => expect(browser).toHaveBeenCalledTimes(1));
      clock.advance(5 * 60_000 + 1);
      server = await start(sender);
      expect((await api(`${path}/reset`, { discarded: true })).ok).toBe(true);
      const [pending] = await store.listOutreachMessages({ humanId });
      if (!pending) throw new Error("Missing recovered draft");
      expect(await store.transitionGmailDraft(pending.id, "gmail_pending", "gmail_opening")).toBeTruthy();
      release.resolve();
      expect((await opened).ok).toBe(false);
      await assertStatus("gmail_opening");
      await assertAccounting(0);
    } finally {
      release.resolve();
      await opened;
      await originalServer.stop();
    }
  });

  test("keeps ambiguous attempts private and waits for the operator to discard the partial draft", async () => {
    const path = await queueDraft();
    browser.mockRejectedValueOnce(new Error(`browser output: ${sender} ${recipient} ${bodyText}`));
    const failed = await api(path, {});
    const responseText = await failed.text();
    for (const privateValue of [sender, recipient, "browser output"]) {
      expect(responseText).not.toContain(privateValue);
      expect(JSON.stringify(await store.listOperatorAudit())).not.toContain(privateValue);
    }
    await assertStatus("gmail_uncertain");
    await api(path, {});
    expect(browser).toHaveBeenCalledTimes(1);
    expect((await api(`${path}/reset`, { discarded: false })).ok).toBe(false);
    await assertStatus("gmail_uncertain");

    expect((await api(`${path}/reset`, { discarded: true })).ok).toBe(true);
    await assertStatus("gmail_pending");
    expect((await api(path, {})).ok).toBe(true);
    await assertStatus("gmail_review");
    expect(browser).toHaveBeenCalledTimes(2);
    await assertAccounting(0);
  });
});

const pgAvailable =
  ["16", "17", "18"].some((v) => existsSync(`/opt/homebrew/opt/postgresql@${v}/bin/pg_ctl`)) ||
  Boolean(findExecutable("pg_ctl"));

describe.skipIf(!pgAvailable)("PgMarketingStore Gmail FSM persistence", () => {
  const dbName = `network_mkt_gmail_${process.pid}`;
  const pgUser = process.env.USER ?? "postgres";
  const adminUrl = `postgres://${encodeURIComponent(pgUser)}@localhost:${DEV_PG_PORT}/postgres`;
  const testDbUrl = `postgres://${encodeURIComponent(pgUser)}@localhost:${DEV_PG_PORT}/${dbName}`;
  const pgClock = new SimClock(Date.parse("2026-11-29T18:00:00Z"));
  let pgStore!: PgMarketingStore;

  async function runAdmin(fn: (sql: SQL) => Promise<void>): Promise<void> {
    const sql = new SQL({ url: adminUrl, max: 1 });
    try {
      await sql.unsafe("set lock_timeout = '5s'");
      await fn(sql);
    } finally {
      await sql.close();
    }
  }

  beforeAll(async () => {
    await devPgUp();
    await runAdmin(async (sql) => {
      const exists = await sql`select 1 from pg_database where datname = ${dbName}`;
      if (!exists.length) await sql.unsafe(`create database ${dbName}`);
    });
    await applySchema(testDbUrl, { reset: true, lockTimeout: "5s" });
    pgStore = new PgMarketingStore(testDbUrl, { clock: pgClock });
    await pgStore.migrate();
  }, 60_000);

  afterAll(async () => {
    if (pgStore) await pgStore.close();
    await runAdmin(async (sql) => {
      await sql.unsafe(`drop database if exists ${dbName} with (force)`);
    });
  }, 30_000);

  test("persists gmail_pending -> gmail_opening -> gmail_review -> sent and STOP cancellation in Postgres", async () => {
    await pgStore.createCampaign({
      id: "pg-gmail-camp",
      slug: "pg-gmail-camp",
      name: "PG Gmail Persistence",
      appId: "ntwrk",
      status: "active",
    });
    await pgStore.upsertAgent({
      id: "pg-gmail-agent",
      personaId: "operator",
      displayName: "Operator",
      appId: "ntwrk",
      provider: "surplus",
    });
    await pgStore.upsertHuman({
      id: "pg-gmail-human",
      handleOrEmailHmac: "pg-gmail-contact-hash",
      channel: "email",
      role: "creator",
      displayLabel: "PG Coordinator",
      contactEmail: "pg-coord@example.test",
      lowestAge: 29,
    });

    const created = await pgStore.createOutreachMessage({
      campaignId: "pg-gmail-camp",
      agentId: "pg-gmail-agent",
      humanId: "pg-gmail-human",
      channel: "email",
      tier: 1,
      subject: "PG walkthrough",
      gmailRecipient: "pg-coord@example.test",
      bodySummary: "Confirmed for Friday at 2pm.",
      leakCheckPass: true,
      desiredStatus: "gmail_pending",
    });
    expect(created.status).toBe("gmail_pending");
    expect(created.gmailRecipient).toBe("pg-coord@example.test");

    const claimed = await pgStore.transitionGmailDraft(created.id, "gmail_pending", "gmail_opening");
    expect(claimed?.status).toBe("gmail_opening");
    expect(claimed?.gmailOpeningAt).toBeTruthy();

    const reviewed = await pgStore.transitionGmailDraft(
      created.id,
      "gmail_opening",
      "gmail_review",
      new Date(claimed!.gmailOpeningAt!),
    );
    expect(reviewed?.status).toBe("gmail_review");

    const sent = await pgStore.finishGmailDraft(created.id, "sent");
    expect(sent?.status).toBe("sent");
    expect(sent?.externalRef).toBe(`gmail:operator-confirmed:${created.id}`);

    const humanAfter = await pgStore.getHuman("pg-gmail-human");
    expect(humanAfter?.dailySendsToday).toBe(1);

    const second = await pgStore.createOutreachMessage({
      campaignId: "pg-gmail-camp",
      agentId: "pg-gmail-agent",
      humanId: "pg-gmail-human",
      channel: "email",
      tier: 1,
      subject: "Second PG draft",
      gmailRecipient: "pg-coord@example.test",
      bodySummary: "Follow-up details.",
      leakCheckPass: true,
      desiredStatus: "gmail_pending",
    });
    const cancelled = await pgStore.cancelPendingOutreachForContact({
      contactEmail: "pg-coord@example.test",
      reason: "gmail_reply_stop",
    });
    expect(cancelled).toBeGreaterThanOrEqual(1);
    expect((await pgStore.getOutreachMessage(second.id))?.status).toBe("blocked_stop");
  });
});
