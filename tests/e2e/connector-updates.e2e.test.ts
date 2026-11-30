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
    toolData(await rpc(st, "peon", "/mcp", "tools/call", { name: "get_updates", arguments: {} }, token));
  const seenAt = async (personId: string, subjectId: string) =>
    (await sql`select seen_at from notify.inbox_items where person_id = ${personId} and subject_id = ${subjectId}`)[0]?.seen_at;

  test("a member whose age drops below 18 reads only their own updates, never one about another member", async () => {
    const phone = newPhone();
    const { b, res } = await webJoin(st, "peon", phone, { age: 30 });
    expect(res.status).toBe(200);
    const m = await member("peon", phone);
    await sql`insert into network.opportunities (id,app_id,kind,state,source,city,objective)
      values ('opp_minor_intro','peon','intro','PROPOSED','network','nyc','A work introduction')`;
    const intro: Outbound = { id: `minor-intro-${st.clock.now()}`, memberId: m.id, body: "Dev, a designer in Brooklyn, would like to meet. Interested?",
      kind: "proactive", type: "probe", oppId: "opp_minor_intro", proactive: true, system: false, ts: st.clock.now() };
    await st.svc.delivered(runtime("peon"), [intro]);
    await st.svc.notify!.add({ personId: m.person_id, app: "peon", eventType: "reminder", subjectId: "minor-own-reminder", urgency: "requested",
      summary: "Your resume workshop is on Saturday." }, st.clock.now());
    const c = await connectMcp(st, "peon", phone, { browser: b });
    expect(c.token?.access_token).toBeTypeOf("string");

    await st.svc.accounts.recordAge(phone, await st.svc.people.getPerson(m.person_id), 16);
    expect((await sql`select age from platform.matching_ages where app_id = 'peon' and member_id = ${m.id}`)[0].age).toBe(16);
    const read = await updates(c.token!.access_token);
    expect(read.updates.map((u: { summary: string }) => u.summary)).toEqual(["Your resume workshop is on Saturday."]);
    expect(await seenAt(m.person_id, "minor-own-reminder")).not.toBeNull();
    expect((await sql`select seen_at from notify.inbox_items where person_id = ${m.person_id} and delivery_id = ${`net:${intro.id}`}`)[0].seen_at).not.toBeNull();
    expect((await updates(c.token!.access_token)).updates).toEqual([]);
  }, T);

  test("an update that fails the output leak gate is withheld and stays unseen", async () => {
    const phone = newPhone();
    const { b, res } = await webJoin(st, "peon", phone, { age: 30 });
    expect(res.status).toBe(200);
    const m = await member("peon", phone);
    await st.svc.notify!.add({ personId: m.person_id, app: "peon", eventType: "relay", subjectId: "leaky-relay", urgency: "requested",
      summary: "Dev says: text me at 415 555 0102." }, st.clock.now());
    await st.svc.notify!.add({ personId: m.person_id, app: "peon", eventType: "reminder", subjectId: "clean-reminder", urgency: "requested",
      summary: "Your call is tomorrow." }, st.clock.now());
    const c = await connectMcp(st, "peon", phone, { browser: b });
    const read = await updates(c.token!.access_token);
    expect(read.updates.map((u: { summary: string }) => u.summary)).toEqual(["Your call is tomorrow."]);
    expect(await seenAt(m.person_id, "clean-reminder")).not.toBeNull();
    expect(await seenAt(m.person_id, "leaky-relay")).toBeNull();
    expect((await updates(c.token!.access_token)).updates).toEqual([]);
    expect(await seenAt(m.person_id, "leaky-relay")).toBeNull();
  }, T);

  test("a leave whose grant cleanup fails is not completed, and a retry ends the app's grants", async () => {
    const phone = newPhone();
    const { b, res } = await webJoin(st, "peon", phone, { age: 30 });
    expect(res.status).toBe(200);
    const m = await member("peon", phone);
    const c = await connectMcp(st, "peon", phone, { browser: b });
    expect(c.token?.access_token).toBeTypeOf("string");
    const grants = async () => Number((await sql`select count(*)::int as n from oauth.grants where person_id = ${m.person_id} and app_id = 'peon'`)[0].n);
    const membership = async () => (await sql`select state from platform.memberships where person_id = ${m.person_id}::uuid and app_id = 'peon'`)[0]?.state;
    expect(await grants()).toBe(1);

    await sql.unsafe(`create function oauth.e2e_refuse_grant_delete() returns trigger language plpgsql as $$
      begin raise exception 'e2e: grant store unavailable'; end $$`);
    await sql.unsafe(`create trigger e2e_refuse_grant_delete before delete on oauth.grants
      for each row when (old.person_id = '${m.person_id}') execute function oauth.e2e_refuse_grant_delete()`);
    const failed = await st.site("peon", "/api/me/delete", { browser: b, json: { scope: "app" } });
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect(await grants()).toBe(1);
    expect(await membership()).toBe("active");

    await sql.unsafe(`drop trigger e2e_refuse_grant_delete on oauth.grants`);
    await sql.unsafe(`drop function oauth.e2e_refuse_grant_delete()`);
    const retried = await st.site("peon", "/api/me/delete", { browser: b, json: { scope: "app" } });
    expect(retried.status).toBe(200);
    expect(await grants()).toBe(0);
    expect(await membership()).toBe("removed");
    expect((await rpc(st, "peon", "/mcp", "tools/call", { name: "get_updates", arguments: {} }, c.token!.access_token)).res.status).toBe(401);
  }, T);

  test("a text leave whose grant cleanup fails is not stored as handled, and the gateway's retry of the same message ends the app's grants", async () => {
    const phone = newPhone();
    const { b, res } = await webJoin(st, "peon", phone, { age: 30 });
    expect(res.status).toBe(200);
    const m = await member("peon", phone);
    const c = await connectMcp(st, "peon", phone, { browser: b });
    expect(c.token?.access_token).toBeTypeOf("string");
    const grants = async () => Number((await sql`select count(*)::int as n from oauth.grants where person_id = ${m.person_id} and app_id = 'peon'`)[0].n);
    const membership = async () => (await sql`select state from platform.memberships where person_id = ${m.person_id}::uuid and app_id = 'peon'`)[0]?.state;
    const messageId = `text-leave-${st.clock.now()}`;
    const leave = async () => {
      const raw = JSON.stringify({ messageId, channel: "blooio", from: phone, to: null, text: "leave peon.biz", transport: "imessage", receivedAt: st.clock.now(), app: "peon" } satisfies TurnRequest);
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
    expect((await rpc(st, "peon", "/mcp", "tools/call", { name: "get_updates", arguments: {} }, c.token!.access_token)).res.status).toBe(401);
  }, T);

  test("spec/connectorTools.md, \"The agent can list the person's standing things and pause or resume one, but never close one\": a pause texts one confirmation with UNDO, and a closed thing cannot be resumed", async () => {
    const phone = newPhone();
    const { b, res } = await webJoin(st, "friends", phone, { age: 30 });
    expect(res.status).toBe(200);
    const m = await member("friends", phone);
    const c = await connectMcp(st, "friends", phone, { browser: b, scope: "membership:read profile:write profile:read" });
    const token = c.token!.access_token as string;
    const tool = async (name: string, args: Record<string, unknown> = {}) => toolData(await rpc(st, "friends", "/mcp", "tools/call", { name, arguments: args }, token));
    const confirmations = async () => (await sql`select body from network.messages where member_id = ${m.id} and type = 'agent_standing_confirmation'`).map(r => r.body as string);
    const messageId = `looking-for-close-${st.clock.now()}`;
    const text = async (body: string) => {
      const raw = JSON.stringify({ messageId, channel: "blooio", from: phone, to: null, text: body, transport: "imessage", receivedAt: st.clock.now(), app: "friends" } satisfies TurnRequest);
      const answer = await st.svc.fetch(new Request(`http://127.0.0.1${TURN_PATH}`, { method: "POST", body: raw,
        headers: { "content-type": "application/json", ...await svcSign(TURN_SECRET, { method: "POST", path: TURN_PATH, id: messageId, body: raw, nowS: Math.floor(st.clock.now() / 1000) }) } }));
      expect(answer.status).toBe(200);
      return (await answer.json()) as { outcome: string };
    };

    expect(await tool("submit_profile", { about: "Find me a climbing partner." })).toMatchObject({ app: "friends", submitted: true });
    const listed = await tool("list_looking_for");
    expect(listed.looking_for).toHaveLength(1);
    const ref = listed.looking_for[0].ref as string;

    const paused = await tool("pause_looking_for", { ref });
    expect(paused).toMatchObject({ app: "friends", changed: true, reason: null, item: { ref, status: "paused" } });
    expect(paused.next_step).toContain("They can reply UNDO to turn it back on");
    const sent = await confirmations();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Reply UNDO to turn it back on.");
    expect(await tool("pause_looking_for", { ref })).toMatchObject({ app: "friends", changed: false, reason: null });
    expect(await confirmations()).toHaveLength(1);

    expect((await text(`close ${ref}`)).outcome).toBe("handled");
    expect(await tool("resume_looking_for", { ref })).toMatchObject({ app: "friends", changed: false, item: null, reason: "closed" });
    expect(await confirmations()).toHaveLength(1);
    expect((await tool("list_looking_for")).looking_for).toEqual([]);
  }, T);

  test("LT-MCP-09 applies the profile cap per grant and the standing cap across grants", async () => {
    const phone = newPhone();
    const joined = await webJoin(st, "friends", phone, { age: 30 });
    expect(joined.res.status).toBe(200);
    const m = await member("friends", phone);
    const scope = "membership:read profile:write profile:read";
    const grant = async () => {
      const connection = await connectMcp(st, "friends", phone, { browser: joined.b, scope });
      const token: unknown = connection.token?.access_token;
      if (typeof token !== "string") throw new Error("Missing synthetic Friends grant");
      return token;
    };
    const first = await grant();
    const second = await grant();
    expect(first !== second).toBe(true);
    expect(await sql`select count(*)::int as n from oauth.grants where
      person_id = ${m.person_id} and app_id = 'friends' and revoked_at is null`).toEqual([{ n: 2 }]);
    const tool = (token: string, name: string, args: Record<string, unknown> = {}) =>
      rpc(st, "friends", "/mcp", "tools/call", { name, arguments: args }, token);

    for (const [name, args] of [
      ["submit_profile", { about: "Short" }],
      ["set_availability", { quietHours: { start: "25:00", end: "08:00" } }],
      ["set_red_lines", { redLines: ["unknown_tag"] }],
    ] as const) {
      const refused = await tool(first, name, args);
      expect(refused.res.status).toBe(200);
      expect(refused.body?.result.isError).toBe(true);
    }

    const profile = await tool(first, "submit_profile", { about: "Find me a climbing partner." });
    expect(profile.res.status).toBe(200);
    expect(toolData(profile)).toMatchObject({ submitted: true });
    for (const [name, args] of [
      ["set_availability", { days: ["tue", "thu"], windows: ["after 6pm"] }],
      ["set_red_lines", { redLines: ["halal"], mode: "replace" }],
      ["set_availability", { days: ["wed"] }],
      ["set_red_lines", { redLines: ["low_noise"], mode: "replace" }],
    ] as const) {
      const saved = await tool(first, name, args);
      expect(saved.res.status).toBe(200);
      expect(toolData(saved)).toMatchObject({ saved: true });
    }
    const capped = await tool(first, "set_availability", { days: ["fri"] });
    expect(capped.res.status).toBe(429);
    expect(capped.res.headers.get("retry-after")).toBe("3600");
    expect(capped.body?.error).toMatchObject({ code: -31029 });
    expect(toolData(await tool(second, "set_availability", { days: ["sat"] }))).toMatchObject({ saved: true });

    const listed = toolData(await tool(first, "list_looking_for"));
    expect(listed.looking_for).toHaveLength(1);
    const ref: unknown = listed.looking_for[0].ref;
    if (typeof ref !== "string") throw new Error("Missing synthetic standing intent");
    const change = async (token: string, name: "pause_looking_for" | "resume_looking_for") => {
      st.clock.advance(60_000);
      const response = await tool(token, name, { ref });
      expect(response.res.status).toBe(200);
      return toolData(response);
    };
    expect(await change(first, "pause_looking_for")).toMatchObject({ changed: true, item: { ref, status: "paused" } });
    expect(await change(second, "pause_looking_for")).toMatchObject({ changed: false, reason: null });
    expect(await change(second, "resume_looking_for")).toMatchObject({ changed: true, item: { ref, status: "active" } });
    expect(await change(first, "pause_looking_for")).toMatchObject({ changed: true, item: { ref, status: "paused" } });
    expect(await change(second, "resume_looking_for")).toMatchObject({ changed: false, reason: "daily_limit", item: null });
    expect(toolData(await tool(second, "list_looking_for")).looking_for).toMatchObject([{ ref, status: "paused" }]);
    const confirmations = await sql`select body, status from network.messages where
      app_id = 'friends' and member_id = ${m.id} and type = 'agent_standing_confirmation' order by ts`;
    expect(confirmations).toHaveLength(3);
    for (const confirmation of confirmations) {
      expect(confirmation).toMatchObject({ status: "dry_run", body: expect.stringContaining("Reply UNDO") });
    }
  }, T);

  test("LT-MCP-09 refuses a member's confirmed job posting as an assistant standing change", async () => {
    const phone = newPhone();
    const joined = await webJoin(st, "peon", phone, { age: 30 });
    expect(joined.res.status).toBe(200);
    const m = await member("peon", phone);
    const turn = async (messageId: string, text: string) => {
      st.clock.advance(60_000);
      const body = JSON.stringify({ messageId, channel: "blooio", transport: "sms", from: phone,
        to: null, text, receivedAt: st.clock.now(), app: "peon" } satisfies TurnRequest);
      const headers = await svcSign(TURN_SECRET, {
        method: "POST", path: TURN_PATH, body, id: messageId, nowS: Math.floor(st.clock.now() / 1000),
      });
      const response = await fetch(new URL(TURN_PATH, st.backendOrigin), {
        method: "POST", headers: { ...headers, "content-type": "application/json" }, body,
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(await turn("cap-posting-draft", "We're hiring a data analyst, level 2, 3 openings, $90k-$125k, remote. Must have SQL level 2"))
      .toMatchObject({ outcome: "handled", replies: [expect.stringMatching(/Reply yes to post it/)] });
    expect(await turn("cap-posting-confirmed", "yes"))
      .toMatchObject({ outcome: "handled", replies: [expect.stringMatching(/^Posted: data analyst/)] });
    const postings = () => sql`select id, status from network.intents where app_id='peon' and member_id=${m.id} and details='peon:job'`;
    const before = await postings();
    expect(before).toMatchObject([{ status: "active" }]);

    const connection = await connectMcp(st, "peon", phone, {
      browser: joined.b, scope: "membership:read profile:write profile:read",
    });
    const token: unknown = connection.token?.access_token;
    if (typeof token !== "string") throw new Error("Missing synthetic Peon grant");
    const tool = (name: string, args: Record<string, unknown> = {}) =>
      rpc(st, "peon", "/mcp", "tools/call", { name, arguments: args }, token);
    const looking = toolData(await tool("list_looking_for")).looking_for;
    expect(looking).toMatchObject([{ kind: "posting", status: "open" }]);
    const ref: unknown = looking[0].ref;
    if (typeof ref !== "string") throw new Error("Missing synthetic Peon posting reference");
    for (const name of ["pause_looking_for", "resume_looking_for"]) {
      const refused = await tool(name, { ref });
      expect(refused.res.status).toBe(200);
      expect(toolData(refused)).toMatchObject({ changed: false, reason: "posting", item: null });
    }
    expect(await postings()).toEqual(before);
    expect(await sql`select id from network.messages where app_id='peon' and member_id=${m.id}
      and type='agent_standing_confirmation'`).toEqual([]);
  }, T);
});
