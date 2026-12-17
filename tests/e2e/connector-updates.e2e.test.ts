import { publicAppId } from "../../packages/core/src/types.ts";
// spec/accountPrivacy.md, "Story: Leave one app and keep my other memberships"
// spec/sharedContext.md, "Story: Let my agent read the safe context for my current account"
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../packages/core/src/svc/contract.ts";
import { svcSign } from "../../packages/core/src/svc/svc-auth.ts";
import type { Outbound } from "../../packages/network/service/channel.ts";
import type { NetworkRuntime } from "../../packages/network/service/runtime.ts";
import { connectMcp, newPhone, pgAvailable, rpc, startStack, toolData, TURN_SECRET, webJoin, type Stack } from "./harness.ts";

const T = 180_000;
let st: Stack;
let sql: SQL;

describe.skipIf(!pgAvailable)("connector updates and grant cleanup", () => {
  beforeAll(async () => {
    st = await startStack();
    sql = new SQL({ url: st.url, max: 2 });
  }, T);
  afterAll(async () => {
    await sql?.close();
    await st?.close();
  }, T);

  const runtime = (app: string) => [...st.svc.runtimes.values()].find(r => r.app.id === app) as NetworkRuntime;
  const member = async (app: string, e164: string) =>
    (await sql`select m.id, m.person_id from network.members m join platform.phone_identities ph on ph.person_id = m.person_id
      where m.app_id = ${app} and ph.e164 = ${e164}`)[0] as { id: string; person_id: string };
  const updates = async (token: string) =>
    toolData(await rpc(st, "career", "/mcp", "tools/call", { name: "get_updates", arguments: {} }, token));
  const seenAt = async (personId: string, subjectId: string) =>
    (await sql`select seen_at from notify.inbox_items where person_id = ${personId} and subject_id = ${subjectId}`)[0]?.seen_at;

  test("a member whose age drops below 18 reads only their own updates, never one about another member", async () => {
    const phone = newPhone();
    const { b, res } = await webJoin(st, "career", phone, { age: 30 });
    expect(res.status).toBe(200);
    const m = await member("career", phone);
    await sql`insert into network.opportunities (id,app_id,kind,state,source,city,objective)
      values ('opp_minor_intro','career','intro','PROPOSED','network','nyc','A work introduction')`;
    const intro: Outbound = { id: `minor-intro-${st.clock.now()}`, memberId: m.id, body: "Dev, a designer in Brooklyn, would like to meet. Interested?",
      kind: "proactive", type: "probe", oppId: "opp_minor_intro", proactive: true, system: false, ts: st.clock.now() };
    await st.svc.delivered(runtime("career"), [intro]);
    await st.svc.notify!.add({ personId: m.person_id, app: "career", eventType: "reminder", subjectId: "minor-own-reminder", urgency: "requested",
      summary: "Your resume workshop is on Saturday." }, st.clock.now());
    const c = await connectMcp(st, "career", phone, { browser: b });
    expect(c.token?.access_token).toBeTypeOf("string");

    await st.svc.accounts.recordAge(phone, await st.svc.people.getPerson(m.person_id), 16);
    expect((await sql`select age from platform.matching_ages where app_id = 'career' and member_id = ${m.id}`)[0].age).toBe(16);
    const read = await updates(c.token!.access_token);
    expect(read.updates.map((u: { summary: string }) => u.summary)).toEqual(["Your resume workshop is on Saturday."]);
    expect(await seenAt(m.person_id, "minor-own-reminder")).not.toBeNull();
    expect((await sql`select seen_at from notify.inbox_items where person_id = ${m.person_id} and delivery_id = ${`net:${intro.id}`}`)[0].seen_at).not.toBeNull();
    expect((await updates(c.token!.access_token)).updates).toEqual([]);
  }, T);

  test("an update that fails the output leak gate is withheld and stays unseen", async () => {
    const phone = newPhone();
    const { b, res } = await webJoin(st, "career", phone, { age: 30 });
    expect(res.status).toBe(200);
    const m = await member("career", phone);
    await st.svc.notify!.add({ personId: m.person_id, app: "career", eventType: "relay", subjectId: "leaky-relay", urgency: "requested",
      summary: "Dev says: text me at 415 555 0102." }, st.clock.now());
    await st.svc.notify!.add({ personId: m.person_id, app: "career", eventType: "reminder", subjectId: "clean-reminder", urgency: "requested",
      summary: "Your call is tomorrow." }, st.clock.now());
    const c = await connectMcp(st, "career", phone, { browser: b });
    const read = await updates(c.token!.access_token);
    expect(read.updates.map((u: { summary: string }) => u.summary)).toEqual(["Your call is tomorrow."]);
    expect(await seenAt(m.person_id, "clean-reminder")).not.toBeNull();
    expect(await seenAt(m.person_id, "leaky-relay")).toBeNull();
    expect((await updates(c.token!.access_token)).updates).toEqual([]);
    expect(await seenAt(m.person_id, "leaky-relay")).toBeNull();
  }, T);

  test("a leave whose grant cleanup fails is not completed, and a retry ends the app's grants", async () => {
    const phone = newPhone();
    const { b, res } = await webJoin(st, "career", phone, { age: 30 });
    expect(res.status).toBe(200);
    const m = await member("career", phone);
    const c = await connectMcp(st, "career", phone, { browser: b });
    expect(c.token?.access_token).toBeTypeOf("string");
    const grants = async () => Number((await sql`select count(*)::int as n from oauth.grants where person_id = ${m.person_id} and app_id = 'career'`)[0].n);
    const membership = async () => (await sql`select state from platform.memberships where person_id = ${m.person_id}::uuid and app_id = 'career'`)[0]?.state;
    expect(await grants()).toBe(1);

    await sql.unsafe(`create function oauth.e2e_refuse_grant_delete() returns trigger language plpgsql as $$
      begin raise exception 'e2e: grant store unavailable'; end $$`);
    await sql.unsafe(`create trigger e2e_refuse_grant_delete before delete on oauth.grants
      for each row when (old.person_id = '${m.person_id}') execute function oauth.e2e_refuse_grant_delete()`);
    const failed = await st.site("career", "/api/me/delete", { browser: b, json: { scope: "app" } });
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect(await grants()).toBe(1);
    expect(await membership()).toBe("active");

    await sql.unsafe(`drop trigger e2e_refuse_grant_delete on oauth.grants`);
    await sql.unsafe(`drop function oauth.e2e_refuse_grant_delete()`);
    const retried = await st.site("career", "/api/me/delete", { browser: b, json: { scope: "app" } });
    expect(retried.status).toBe(200);
    expect(await grants()).toBe(0);
    expect(await membership()).toBe("removed");
    expect((await rpc(st, "career", "/mcp", "tools/call", { name: "get_updates", arguments: {} }, c.token!.access_token)).res.status).toBe(401);
  }, T);

  test("a text leave whose grant cleanup fails is not stored as handled, and the gateway's retry of the same message ends the app's grants", async () => {
    const phone = newPhone();
    const { b, res } = await webJoin(st, "career", phone, { age: 30 });
    expect(res.status).toBe(200);
    const m = await member("career", phone);
    const c = await connectMcp(st, "career", phone, { browser: b });
    expect(c.token?.access_token).toBeTypeOf("string");
    const grants = async () => Number((await sql`select count(*)::int as n from oauth.grants where person_id = ${m.person_id} and app_id = 'career'`)[0].n);
    const membership = async () => (await sql`select state from platform.memberships where person_id = ${m.person_id}::uuid and app_id = 'career'`)[0]?.state;
    const messageId = `text-leave-${st.clock.now()}`;
    const leave = async () => {
      const raw = JSON.stringify({ messageId, channel: "blooio", from: phone, to: null, text: "leave peon.biz", transport: "imessage", receivedAt: st.clock.now(), app: publicAppId("career") } satisfies TurnRequest);
      return st.svc.fetch(new Request(`http://127.0.0.1${TURN_PATH}`, { method: "POST", body: raw,
        headers: { "content-type": "application/json", ...await svcSign(TURN_SECRET, { method: "POST", path: TURN_PATH, id: messageId, body: raw, nowS: Math.floor(st.clock.now() / 1000) }) } }));
    };

    await sql.unsafe(`create function oauth.e2e_refuse_text_grant_delete() returns trigger language plpgsql as $$
      begin raise exception 'e2e: grant store unavailable'; end $$`);
    await sql.unsafe(`create trigger e2e_refuse_text_grant_delete before delete on oauth.grants
      for each row when (old.person_id = '${m.person_id}') execute function oauth.e2e_refuse_text_grant_delete()`);
    const failed = await leave();
    expect(failed.status).toBe(409);
    expect(await failed.json()).toEqual({ error: "turn_failed", retryable: true });
    expect(await grants()).toBe(1);
    expect(await membership()).toBe("active");

    await sql.unsafe(`drop trigger e2e_refuse_text_grant_delete on oauth.grants`);
    await sql.unsafe(`drop function oauth.e2e_refuse_text_grant_delete()`);
    const retried = await leave();
    expect(retried.status).toBe(200);
    expect(await retried.json()).toMatchObject({ outcome: "handled" });
    expect(await grants()).toBe(0);
    expect(await membership()).toBe("removed");
    expect((await rpc(st, "career", "/mcp", "tools/call", { name: "get_updates", arguments: {} }, c.token!.access_token)).res.status).toBe(401);
  }, T);

  test("only three assistant changes to a standing request commit in one day", async () => {
    const phone = newPhone();
    const { b, res } = await webJoin(st, "friendship", phone, { age: 30 });
    expect(res.status).toBe(200);
    const c = await connectMcp(st, "friendship", phone, { browser: b, scope: "membership:read profile:write profile:read" });
    const token = c.token!.access_token as string;
    const tool = async (name: string, args: Record<string, unknown> = {}) =>
      toolData(await rpc(st, "friendship", "/mcp", "tools/call", { name, arguments: args }, token));
    expect(await tool("submit_profile", { about: "Find me a climbing partner." })).toMatchObject({ submitted: true });
    const ref = (await tool("list_looking_for")).looking_for[0].ref as string;
    for (const name of ["pause_looking_for", "resume_looking_for", "pause_looking_for"]) {
      expect(await tool(name, { ref })).toMatchObject({ changed: true, reason: null });
    }
    expect(await tool("resume_looking_for", { ref })).toMatchObject({ changed: false, reason: "daily_limit" });
    expect((await tool("list_looking_for")).looking_for).toMatchObject([{ ref, status: "paused" }]);
  }, T);

  test("spec/connectorTools.md, \"The agent can list the person's standing things and pause or resume one, but never close one\": a pause texts one confirmation with UNDO, and a closed thing cannot be resumed", async () => {
    const phone = newPhone();
    const { b, res } = await webJoin(st, "friendship", phone, { age: 30 });
    expect(res.status).toBe(200);
    const m = await member("friendship", phone);
    const c = await connectMcp(st, "friendship", phone, { browser: b, scope: "membership:read profile:write profile:read" });
    const token = c.token!.access_token as string;
    const tool = async (name: string, args: Record<string, unknown> = {}) => toolData(await rpc(st, "friendship", "/mcp", "tools/call", { name, arguments: args }, token));
    const confirmations = async () => (await sql`select body from network.messages where member_id = ${m.id} and type = 'agent_standing_confirmation'`).map(r => r.body as string);
    const messageId = `looking-for-close-${st.clock.now()}`;
    const text = async (body: string) => {
      const raw = JSON.stringify({ messageId, channel: "blooio", from: phone, to: null, text: body, transport: "imessage", receivedAt: st.clock.now(), app: publicAppId("friendship") } satisfies TurnRequest);
      const answer = await st.svc.fetch(new Request(`http://127.0.0.1${TURN_PATH}`, { method: "POST", body: raw,
        headers: { "content-type": "application/json", ...await svcSign(TURN_SECRET, { method: "POST", path: TURN_PATH, id: messageId, body: raw, nowS: Math.floor(st.clock.now() / 1000) }) } }));
      expect(answer.status).toBe(200);
      return (await answer.json()) as { outcome: string };
    };

    expect(await tool("submit_profile", { about: "Find me a climbing partner." })).toMatchObject({ app: "friendship", submitted: true });
    const listed = await tool("list_looking_for");
    expect(listed.looking_for).toHaveLength(1);
    const ref = listed.looking_for[0].ref as string;

    const paused = await tool("pause_looking_for", { ref });
    expect(paused).toMatchObject({ app: "friendship", changed: true, reason: null, item: { ref, status: "paused" } });
    expect(paused.next_step).toContain("They can reply UNDO to turn it back on");
    const sent = await confirmations();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Reply UNDO to turn it back on.");
    expect(await tool("pause_looking_for", { ref })).toMatchObject({ app: "friendship", changed: false, reason: null });
    expect(await confirmations()).toHaveLength(1);

    expect((await text(`close ${ref}`)).outcome).toBe("handled");
    expect(await tool("resume_looking_for", { ref })).toMatchObject({ app: "friendship", changed: false, item: null, reason: "closed" });
    expect(await confirmations()).toHaveLength(1);
    expect((await tool("list_looking_for")).looking_for).toEqual([]);
  }, T);

  test("spec/connectorTools.md, \"The agent can list the person's standing things and pause or resume one, but never close one\": an exchange pause texts one confirmation, and a repeat pause changes nothing", async () => {
    const phone = newPhone();
    expect((await st.staff("/apps/ntwrk/invite", { phone })).status).toBe(200);
    const { b, res } = await webJoin(st, "ntwrk", phone, { age: 30, homeCity: "nyc" });
    expect(res.status).toBe(200);
    const m = await member("ntwrk", phone);
    const ref = "EX-ABCDABCDABCD";
    const now = new Date(st.clock.now());
    const expires = new Date(st.clock.now() + 7 * 24 * 3600 * 1000);
    await sql`insert into network.exchange_items (id, ref, app_id, member_id, side, category, sub_category, mode, title, summary, city, neighborhood, price_cents, tags, shared_roommate_gender_pref, status, renewal_count, expires_at, created_at, updated_at)
      values (gen_random_uuid(), ${ref}, 'ntwrk', ${m.id}, 'offering', 'items', 'items_free', 'free', 'Spare climbing chalk bag', 'Clean chalk bag ready for pickup.', 'nyc', null, 0, '{}'::text[], null, 'active', 0, ${expires}, ${now}, ${now})`;
    const c = await connectMcp(st, "ntwrk", phone, { browser: b, scope: "membership:read profile:write profile:read" });
    const token = c.token!.access_token as string;
    const tool = async (name: string, args: Record<string, unknown> = {}) => toolData(await rpc(st, "ntwrk", "/mcp", "tools/call", { name, arguments: args }, token));
    const confirmations = async () => (await sql`select body from network.messages where member_id = ${m.id} and type = 'agent_standing_confirmation'`).map(r => r.body as string);
    const status = async () => (await sql`select status from network.exchange_items where ref = ${ref}`)[0].status as string;

    const pauses = await Promise.all([tool("pause_looking_for", { ref }), tool("pause_looking_for", { ref })]);
    expect(pauses.filter(p => p.changed)).toHaveLength(1);
    expect(pauses.filter(p => !p.changed)).toHaveLength(1);
    expect(pauses.find(p => p.changed)).toMatchObject({ app: "ntwrk", changed: true, reason: null, item: { ref, status: "paused" } });
    expect(await status()).toBe("paused");
    const sent = await confirmations();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(ref);
    expect(sent[0]).toContain(`resume ${ref}`);
    expect(await tool("pause_looking_for", { ref })).toMatchObject({ app: "ntwrk", changed: false, reason: null });
    expect(await confirmations()).toHaveLength(1);
    expect(await tool("resume_looking_for", { ref })).toMatchObject({ app: "ntwrk", changed: true, reason: null, item: { ref, status: "active" } });
    expect(await status()).toBe("active");
    expect(await confirmations()).toHaveLength(2);
    expect(await tool("pause_looking_for", { ref })).toMatchObject({ app: "ntwrk", changed: true, reason: null });
    expect(await confirmations()).toHaveLength(3);
    expect(await tool("resume_looking_for", { ref })).toMatchObject({ app: "ntwrk", changed: false, item: null, reason: "daily_limit" });
    expect(await status()).toBe("paused");
    expect(await confirmations()).toHaveLength(3);
  }, T);
});
