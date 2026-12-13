// spec/staffPermissions.md, "Story: Take a gate or safety step in the console as myself"
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { serveHttp } from "../../../packages/core/src/runtime/http.ts";
import { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import { NetworkService } from "../../../packages/network/service/service.ts";
import { createServer } from "../src/server.ts";
import type { AuditEntry } from "../src/types.ts";
import { dropTestDb, pgAvailable, testDb } from "./pg.ts";

const PLAN = "0b6c2c2e-8a4e-4a39-9d53-0f9a5d2c7e11";
const REQUEST = "5d0c1f2a-3b4c-4d5e-8f60-718293a4b5c6";

test.skipIf(!pgAvailable)("console staff steps carry the signed-in person to the staff API, and the staff API refuses a shared token", async () => {
  const url = await testDb();
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 2, 16));
  const consoleToken = "fixture-console-service-token-0001", rawToken = "fixture-shared-peon-admin-token-01";
  const network = new NetworkService({ url, clock, photoStorage: null, notify: false, log: () => {},
    env: { PLATFORM_ENV: "dev" },
    networks: [{ id: "ntwrk:nyc", matchingEnabled: false }, { id: "peon:nyc", matchingEnabled: false }, { id: "slop:nyc", matchingEnabled: false }],
    tokens: `admin@*:${consoleToken},admin@peon:${rawToken}`, consoleToken,
  });
  const delegated: Array<{ method: string; path: string; actor: string | null; status: number }> = [];
  const audit: AuditEntry[] = [];
  const auditAt: number[] = [];
  const peonAdmin = "fixture-peon-admin", peonSafety = "fixture-peon-safety", peonReviewer = "fixture-peon-reviewer";
  const slopReviewer = "fixture-slop-reviewer", globalAdmin = "fixture-global-admin", ntwrkAdmin = "fixture-ntwrk-admin";
  let http: Awaited<ReturnType<typeof serveHttp>> | undefined;
  let consoleServer: Awaited<ReturnType<typeof createServer>> | undefined;
  try {
    await network.start();
    http = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: async req => {
      const answer = await network.fetch(req);
      if (new URL(req.url).pathname !== "/health") delegated.push({ method: req.method, path: new URL(req.url).pathname, actor: req.headers.get("x-network-staff-id"), status: answer.status });
      return answer;
    } });
    const observatory = consoleServer = await createServer({ hostname: "127.0.0.1", port: 0, mode: "real", realOnly: true, platformEnv: "dev",
      tokens: [`admin@peon:${peonAdmin}`, `safety@peon:${peonSafety}`, `reviewer@peon:${peonReviewer}`, `reviewer@slop:${slopReviewer}`,
        `admin@*:${globalAdmin}`, `admin@ntwrk:${ntwrkAdmin}`].join(","), minTokenLength: 10,
      staffRolesUrl: false, peopleUrl: false,
      real: { url, service: { url: http.url.href, token: consoleToken } },
      audit: { kind: "file", async write(entry) { audit.push(entry); auditAt.push(delegated.length); }, async list() { return audit; }, async close() {} },
    });
    const api = (path: string, token: string | null, body?: object, extra: Record<string, string> = {}) => fetch(new URL(path, observatory.url), {
      method: body ? "POST" : "GET",
      headers: { "x-observatory-mode": "real", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}), ...extra },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const idOf = async (token: string) => (await (await api("/api/me", token)).json()).id as string;
    const reason = "support ticket 4411 checked";

    const steps: Array<{ token: string; path: string; body?: object; service: string; action: string; targetId?: string }> = [
      { token: peonReviewer, path: "/api/staff/postings?app=peon&managerId=m-1", service: "/postings", action: "step_read_postings" },
      { token: peonAdmin, path: "/api/staff/postings?app=peon", body: { managerId: "m-1", must: [], nice: [] }, service: "/postings", action: "step_save_posting" },
      { token: peonAdmin, path: "/api/staff/postings/post-1/close?app=peon", body: { reason: "filled" }, service: "/postings/post-1/close", action: "step_close_posting", targetId: "post-1" },
      { token: peonAdmin, path: "/api/staff/employers/m-1/verify?app=peon", body: { company: "Acme", note: "registry checked" }, service: "/employers/m-1/verify", action: "step_verify_employer", targetId: "m-1" },
      { token: peonSafety, path: "/api/staff/home-help?app=peon", service: "/safety/home-help", action: "step_read_home_help" },
      { token: peonSafety, path: `/api/staff/home-help/${PLAN}?app=peon`, body: { action: "close", revision: 1 }, service: `/safety/home-help/${PLAN}`, action: "step_decide_home_help", targetId: PLAN },
      { token: peonReviewer, path: "/api/staff/member-invitations?app=peon", service: "/review/member-invitations", action: "step_read_member_invitations" },
      { token: peonSafety, path: "/api/staff/member-invitations?app=peon", body: { id: "inv-1", decision: "deny" }, service: "/review/member-invitations", action: "step_decide_member_invitation" },
      { token: ntwrkAdmin, path: "/api/staff/invite/seed?app=ntwrk", body: {}, service: "/apps/ntwrk/invite/seed", action: "step_seed_invitations" },
      { token: peonSafety, path: "/api/staff/members/m-1/verify?app=peon", body: { check: "age", result: "pass", note: "document checked" }, service: "/members/m-1/verify", action: "step_verify_member", targetId: "m-1" },
      { token: ntwrkAdmin, path: "/api/staff/invite?app=ntwrk", body: { phone: "+12125550142" }, service: "/invite", action: "step_invite_member" },
      { token: peonReviewer, path: "/api/staff/signals?app=peon", service: "/signals", action: "step_read_agent_signals" },
      { token: peonSafety, path: "/api/staff/signals/sig-1?app=peon", body: { decision: "dismiss", reason }, service: "/signals/sig-1", action: "step_decide_agent_signal", targetId: "sig-1" },
      { token: globalAdmin, path: "/api/staff/privacy/requests", body: { reason }, service: "/privacy/requests", action: "step_open_privacy_request" },
      { token: globalAdmin, path: `/api/staff/privacy/requests/${REQUEST}/confirm`, body: { reason }, service: `/privacy/requests/${REQUEST}/confirm`, action: "step_confirm_privacy_request", targetId: REQUEST },
      { token: globalAdmin, path: "/api/staff/privacy/replay", body: { reason }, service: "/privacy/replay", action: "step_replay_privacy" },
      { token: globalAdmin, path: "/api/staff/inbound/resolve", body: { id: "msg:blooio:never-stuck" }, service: "/inbound/resolve", action: "step_resolve_inbound_turn" },
      { token: globalAdmin, path: "/api/staff/turn-watch", service: "/ops/turns", action: "step_read_turn_watch" },
      { token: peonReviewer, path: "/api/staff/review/judged?app=peon&since=0", service: "/review/judged", action: "step_read_review_judged" },
      { token: peonSafety, path: "/api/staff/review/judged/opp-1/0?app=peon", service: "/review/judged/opp-1/0", action: "step_read_review_judged", targetId: "opp-1" },
      { token: peonReviewer, path: "/api/staff/review/opp-1/stop?app=peon", body: { revision: 0 }, service: "/review/opp-1/stop", action: "step_stop_review", targetId: "opp-1" },
      { token: slopReviewer, path: "/api/staff/external-events/luma-1/rsvps?app=slop&city=nyc", body: { action: "reconcile", guestId: "gst-review" }, service: "/apps/slop/external-events/luma-1/rsvps", action: "step_review_external_rsvp", targetId: "luma-1" },
      { token: ntwrkAdmin, path: "/api/staff/teen-intros?app=ntwrk", body: { on: false, reason }, service: "/teen-intros", action: "step_switch_teen_intros" },
      { token: peonSafety, path: "/api/staff/safety/older-than-stated?app=peon", body: { memberId: "m-1", reason }, service: "/safety/older-than-stated", action: "step_report_older_than_stated" },
    ];
    for (const s of steps) {
      const person = await idOf(s.token);
      const before = delegated.length, auditBefore = audit.length;
      const answer = await api(s.path, s.token, s.body);
      expect([401, 403], `${s.path} answered ${answer.status}`).not.toContain(answer.status);
      const sent = delegated.slice(before);
      expect(sent.map(row => [row.path, row.actor]), s.path).toEqual([[s.service, person]]);
      const rows = audit.slice(auditBefore).map((row, i) => ({ row, forwards: auditAt[auditBefore + i] })).filter(r => r.row.action === s.action);
      expect(rows.map(r => [r.row.actor, r.row.detail?.phase ?? null, r.forwards, r.row.targetId ?? null]), s.path).toEqual(s.body
        ? [[person, "requested", before, s.targetId ?? null], [person, "result", before + 1, s.targetId ?? null]]
        : [[person, null, before, s.targetId ?? null]]);
      expect(rows[0]!.row).toMatchObject({ app: expect.any(String), ok: true });
    }
    const resolved = await api("/api/staff/inbound/resolve", globalAdmin, { id: "msg:blooio:never-stuck" });
    expect([resolved.status, await resolved.json()]).toEqual([409, { ok: false, reason: "not_stuck" }]);
    const watch = await api("/api/staff/turn-watch", globalAdmin);
    expect([watch.status, await watch.json()]).toEqual([200, { ok: true, conditions: expect.any(Array) }]);
    expect((await sql`select count(*)::int as n from network.staff_audit where action = 'read_turn_watch' and actor = ${await idOf(globalAdmin)}`)[0]).toEqual({ n: 2 });
    expect(audit.filter(row => row.action === "step_resolve_inbound_turn").map(row => [row.detail?.phase, row.ok]))
      .toEqual([["requested", true], ["result", false], ["requested", true], ["result", false]]);
    const replay = audit.filter(row => row.action === "step_replay_privacy");
    expect(replay.map(row => [row.actor, row.detail?.phase, row.ok])).toEqual([[await idOf(globalAdmin), "requested", true], [await idOf(globalAdmin), "result", true]]);

    const people = await Promise.all([peonAdmin, peonSafety, peonReviewer, slopReviewer, globalAdmin, ntwrkAdmin].map(idOf));
    const serviceActors = (await sql`select distinct actor from network.staff_audit order by actor`).map((row: any) => row.actor as string);
    expect(serviceActors.length).toBeGreaterThan(0);
    expect(serviceActors.every(actor => people.includes(actor)), serviceActors.join(",")).toBe(true);
    expect((await sql`select actor from network.staff_audit where action = 'verify_employer'`).map((row: any) => row.actor)).toEqual([await idOf(peonAdmin)]);
    expect((await sql`select distinct actor from network.staff_audit where action = 'privacy_replay'`).map((row: any) => row.actor)).toEqual([await idOf(globalAdmin)]);

    const verify = "/api/staff/employers/m-1/verify?app=peon", decision = { company: "Acme", note: "registry checked" };
    const quiet = delegated.length;
    expect((await api(verify, null, decision)).status).toBe(401);
    expect((await api(verify, peonSafety, decision)).status).toBe(403);
    expect((await api(verify, peonReviewer, decision)).status).toBe(403);
    expect((await api(verify, slopReviewer, decision)).status).toBe(403);
    expect((await api("/api/staff/postings?app=peon", slopReviewer)).status).toBe(403);
    expect((await api("/api/staff/signals?app=peon", slopReviewer)).status).toBe(403);
    expect((await api("/api/staff/review/judged?app=peon", slopReviewer)).status).toBe(403);
    expect((await api("/api/staff/review/opp-1/stop?app=peon", slopReviewer, { revision: 0 })).status).toBe(403);
    expect((await api("/api/staff/external-events/luma-1/rsvps?app=slop&city=nyc", peonReviewer, { action: "reconcile", guestId: "gst-review" })).status).toBe(403);
    expect((await api("/api/staff/review/judged/opp-1/x?app=peon", peonReviewer)).status).toBe(400);
    expect((await api("/api/staff/employers/m-1/verify?app=slop", globalAdmin, decision)).status).toBe(403);
    expect((await api("/api/staff/privacy/replay", peonAdmin, { reason })).status).toBe(403);
    expect((await api("/api/staff/privacy/replay", ntwrkAdmin, { reason })).status).toBe(403);
    expect((await api("/api/staff/inbound/resolve?app=ntwrk", ntwrkAdmin, { id: "msg:blooio:never-stuck" })).status).toBe(403);
    expect((await api("/api/staff/turn-watch?app=peon", peonAdmin)).status).toBe(403);
    expect((await api("/api/staff/safety/older-than-stated?app=peon", peonReviewer, { memberId: "m-1" })).status).toBe(403);
    expect((await api("/api/staff/teen-intros?app=ntwrk", peonSafety, { on: false })).status).toBe(403);
    expect((await api("/api/staff/home-help?app=peon", peonAdmin.replace("admin", "nobody"))).status).toBe(401);
    expect(delegated.length).toBe(quiet);
    expect(audit.filter(row => row.action === "step_verify_employer" && row.detail?.refused === "forbidden").length).toBe(4);

    const forged = await api(verify, peonAdmin, decision, { "x-network-staff-id": "mallory@example.org" });
    expect(forged.status).toBe(409);
    expect(delegated.at(-1)).toMatchObject({ path: "/employers/m-1/verify", actor: await idOf(peonAdmin) });
    expect((await sql`select count(*)::int as n from network.staff_audit where actor = 'mallory@example.org'`)[0]).toEqual({ n: 0 });

    const direct = (token: string, staff?: string) => network.fetch(new Request("http://127.0.0.1/employers/m-1/verify?app=peon", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(staff ? { "x-network-staff-id": staff } : {}) }, body: JSON.stringify(decision),
    }));
    for (const answer of [await direct(rawToken), await direct(rawToken, "mallory@example.org"), await direct(consoleToken)]) {
      expect(answer.status).toBe(403);
      expect(await answer.json()).toMatchObject({ ok: false, code: "named_reviewer_required" });
    }
    const decide = (path: string, payload: object | null, token: string, staff?: string) => network.fetch(new Request(`http://127.0.0.1${path}?app=peon`, {
      method: payload ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, ...(payload ? { "content-type": "application/json" } : {}), ...(staff ? { "x-network-staff-id": staff } : {}) },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    }));
    const tokenOf = (token: string) => `token:admin#${createHash("sha256").update(token).digest("hex").slice(0, 8)}`;
    const reviewDesk: Array<[string, object | null]> = [
      ["/review/opp-never-queued", { decision: "approve", revision: 0 }],
      ["/review/opp-never-queued/stop", { revision: 0 }],
      ["/review/judged", null],
    ];
    for (const [path, payload] of reviewDesk) {
      for (const [token, staff] of [[rawToken, undefined], [rawToken, "mallory@example.org"], [consoleToken, undefined], [consoleToken, "ops.lead@example.org"]] as const) {
        const answer = await decide(path, payload, token, staff);
        const body = await answer.json();
        expect([path, staff ?? null, answer.status === 401 || answer.status === 403 ? body.code ?? body.error : "admitted"]).toEqual([path, staff ?? null, "admitted"]);
      }
    }
    expect((await sql`select distinct actor from network.staff_audit where target_id = 'opp-never-queued' order by actor`).map((row: any) => row.actor as string))
      .toEqual(["ops.lead@example.org", tokenOf(consoleToken), tokenOf(rawToken)].sort());
    expect((await sql`select distinct actor from network.staff_audit where action = 'read_review_judged' order by actor`).map((row: any) => row.actor as string).filter((actor: string) => !people.includes(actor)))
      .toEqual(["ops.lead@example.org", tokenOf(consoleToken), tokenOf(rawToken)].sort());
    expect((await sql`select count(*)::int as n from network.staff_audit where actor = 'mallory@example.org'`)[0]).toEqual({ n: 0 });
    const decisions: Array<[string, object]> = [
      ["/safety/hold", { memberId: "m-1", note: "report checked" }],
      ["/safety/ban", { memberId: "m-1", by: "person", note: "report checked" }],
      ["/safety/dismiss", { reportId: "r-1", note: "report checked" }],
      ["/safety/lift", { memberId: "m-1", note: "report checked" }],
      ["/safety/close", { caseId: "sc-1", note: "report checked" }],
      ["/safety/clear-minor", { memberId: "m-1", note: "age checked by staff" }],
      ["/safety/older-than-stated", { memberId: "m-1" }],
      ["/teen-intros", { on: false }],
    ];
    for (const [path, payload] of decisions) {
      for (const answer of [await decide(path, payload, rawToken), await decide(path, payload, rawToken, "mallory@example.org"), await decide(path, payload, consoleToken)]) {
        expect([path, answer.status, (await answer.json()).code]).toEqual([path, 403, "named_reviewer_required"]);
      }
      const named = await decide(path, payload, consoleToken, "ops.lead@example.org");
      if (path === "/teen-intros") {
        expect([named.status, await named.json()]).toEqual([403, { ok: false, code: "forbidden", reason: "staff_grants_required" }]);
      } else {
        expect([path, named.status === 403 ? (await named.json()).code : "admitted"]).toEqual([path, "admitted"]);
      }
    }
    const relay = await network.fetch(new Request("http://127.0.0.1/staff/relay/held?app=peon", { headers: { authorization: `Bearer ${rawToken}` } }));
    expect(relay.status).toBe(403);
    expect((await direct(consoleToken, "ops.lead@example.org")).status).toBe(409);
    const finalActors = (await sql`select distinct actor from network.staff_audit order by actor`).map((row: any) => row.actor as string);
    expect(finalActors.filter(actor => !people.includes(actor))).toEqual(["ops.lead@example.org", tokenOf(consoleToken), tokenOf(rawToken)].sort());
    expect((await sql`select distinct actor from network.staff_audit where target_id <> 'opp-never-queued' and action <> 'read_review_judged' order by actor`)
      .map((row: any) => row.actor as string).filter((actor: string) => !people.includes(actor))).toEqual(["ops.lead@example.org"]);

    const lonelyAudit: AuditEntry[] = [];
    const lonely = await createServer({ hostname: "127.0.0.1", port: 0, mode: "real", realOnly: true, platformEnv: "dev",
      tokens: `admin@*:${globalAdmin}`, minTokenLength: 10, staffRolesUrl: false, peopleUrl: false,
      real: { url, service: false },
      audit: { kind: "file", async write(entry) { lonelyAudit.push(entry); }, async list() { return lonelyAudit; }, async close() {} },
    });
    try {
      const unserved = await fetch(new URL("/api/staff/invite?app=ntwrk", lonely.url), { method: "POST",
        headers: { "x-observatory-mode": "real", authorization: `Bearer ${globalAdmin}`, "content-type": "application/json" }, body: JSON.stringify({ phone: "+12125550143" }) });
      expect([unserved.status, (await unserved.json()).code]).toEqual([503, "read_only"]);
      expect(lonelyAudit.filter(row => row.action === "step_invite_member")).toEqual([]);
    } finally { await lonely.stop(); }
  } finally {
    await consoleServer?.stop();
    await http?.stop(true);
    await network.close();
    await sql.close();
    await dropTestDb();
  }
}, 120_000);

test.skipIf(!pgAvailable)("LT-OBS-05 scoped safety stops both teen networks and only an audited admin restores them",
  () => exerciseTeenStaffStep("switch"), 120_000);

test.skipIf(!pgAvailable)("staff age checks bind each pass to the app and refuse a stale pass after a failure",
  () => exerciseTeenStaffStep("age"), 300_000);

async function exerciseTeenStaffStep(step: "age" | "switch") {
  const url = await testDb();
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 2, 16));
  const consoleToken = "fixture-teen-switch-service-token";
  const appIds = ["friends", "ntwrk", "peon", "slop"] as const;
  const network = new NetworkService({
    url, clock, notify: false, photoStorage: null, log: () => {}, env: { PLATFORM_ENV: "dev" },
    networks: appIds.map(app => ({ id: `${app}:nyc`, matchingEnabled: false })),
    tokens: `admin@*:${consoleToken}`, consoleToken,
  });
  const scopedSafety = "fixture-teen-switch-friends-safety";
  const fullSafety = "fixture-teen-switch-both-apps-safety";
  const admin = "fixture-teen-switch-global-admin";
  let http: Awaited<ReturnType<typeof serveHttp>> | undefined;
  let consoleServer: Awaited<ReturnType<typeof createServer>> | undefined;
  const stoppedNetworks = async () => (await sql<{ id: string }[]>`
    select id from network.network_state where state ? 'teenStop' order by id
  `).map(({ id }) => id);
  try {
    await network.start();
    if (step === "age") await sql`insert into network.members (app_id, id, name, home_city, age, joined_at, account_status) values
      ('friends','age-friend','Ana','nyc',16,${new Date(clock.now())},'active'),
      ('ntwrk','age-peer','Mia','nyc',18,${new Date(clock.now())},'active')`;
    http = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: req => network.fetch(req) });
    const service = { url: http.url.href, token: consoleToken };
    const opts = {
      hostname: "127.0.0.1", port: 0, mode: "real", realOnly: true, platformEnv: "dev",
      tokens: `safety@friends:${scopedSafety},safety@friends:${fullSafety},safety@ntwrk:${fullSafety},admin@*:${admin}`,
      staffRolesUrl: false, peopleUrl: false, real: { url, service }, audit: { url },
    } as const;
    consoleServer = await createServer(opts);
    const consoleUrl = consoleServer.url;
    const identity = async (token: string) => {
      const answer = await fetch(new URL("/api/me", consoleUrl), { headers: { authorization: `Bearer ${token}` } });
      expect(answer.status).toBe(200);
      return (await answer.json()).id as string;
    };
    if (step === "age") {
      const check = async (app: string, id: string, token: string, outcome: "pass" | "fail", version: string) =>
        fetch(new URL(`/api/staff/members/${id}/verify?app=${app}`, consoleUrl), {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-observatory-mode": "real" },
          body: JSON.stringify({ check: "age", result: outcome, expectedAgeVersion: version, note: "Staff reviewed age." }),
        });
      const read = async (app: string, id: string) => {
        const response = await fetch(new URL(`/api/member/${id}?app=${app}`, consoleUrl), { headers: { authorization: `Bearer ${fullSafety}` } });
        expect(response.status).toBe(200);
        return (await response.json() as { ageCheck: { result: string; version: string } }).ageCheck;
      };
      expect((await check("ntwrk", "age-peer", scopedSafety, "pass", "pending")).status).toBe(403);
      for (const [app, id] of [["friends", "age-friend"], ["ntwrk", "age-peer"]] as const) {
        const initial = await read(app, id);
        expect(initial.result).toBe("pending");
        expect((await check(app, id, fullSafety, "fail", initial.version)).status).toBe(200);
        const refused = await check(app, id, admin, "pass", initial.version);
        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject({ ok: false, reason: "age_check_stale" });
        const failed = await read(app, id);
        expect(failed.result).toBe("fail");
        expect((await check(app, id, admin, "pass", failed.version)).status).toBe(200);
        expect((await read(app, id)).result).toBe("pass");
      }
      const reviewers = await sql`select distinct actor from network.staff_audit where action = 'safety'
        and target_id in ('age-friend', 'age-peer') and detail->>'phase' = 'result'`;
      expect(reviewers.map(row => row.actor).sort()).toEqual([await identity(fullSafety), await identity(admin)].sort());
      return;
    }
    const readSwitches = async () => {
      const result = await fetch(new URL("/health", service.url), { headers: { authorization: `Bearer ${consoleToken}` } });
      expect(result.status).toBe(200);
      const data = (await result.json()) as { networks: Array<{ network: string; teenIntrosEnabled: boolean }> };
      return Object.fromEntries(data.networks.map(row => [row.network, row.teenIntrosEnabled]));
    };
    const switchIntros = (token: string, on: boolean, base = consoleUrl) =>
      fetch(new URL("/api/staff/teen-intros?app=friends", base), {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-observatory-mode": "real" },
        body: JSON.stringify({ on }),
      });
    const [scopedActor, safetyActor, adminActor] = await Promise.all([scopedSafety, fullSafety, admin].map(identity));
    const on = { "friends:nyc": true, "ntwrk:nyc": true, "peon:nyc": false, "slop:nyc": false };
    const off = { ...on, "friends:nyc": false, "ntwrk:nyc": false };
    const stopped = ["friends:nyc", "ntwrk:nyc"];
    expect(await readSwitches()).toEqual(on);
    expect((await switchIntros(scopedSafety, false)).status).toBe(403);
    expect(await stoppedNetworks()).toEqual([]);
    expect(await readSwitches()).toEqual(on);

    const stop = await switchIntros(fullSafety, false);
    expect([stop.status, await stop.json()]).toEqual([200, { ok: true }]);
    try {
      expect(await stoppedNetworks()).toEqual(stopped);
      expect(await readSwitches()).toEqual(off);
      expect((await switchIntros(fullSafety, true)).status).toBe(403);
      const readOnlyAudit = new URL(url);
      readOnlyAudit.searchParams.set("options", "-c default_transaction_read_only=on");
      const noAudit = await createServer({ ...opts, audit: { url: readOnlyAudit.href } });
      try {
        expect((await switchIntros(admin, true, noAudit.url)).status).toBe(503);
      } finally { await noAudit.stop(); }
      expect(await stoppedNetworks()).toEqual(stopped);
      expect(await readSwitches()).toEqual(off);
    } finally {
      const restore = await switchIntros(admin, true);
      expect([restore.status, await restore.json()]).toEqual([200, { ok: true }]);
    }
    expect(await stoppedNetworks()).toEqual([]);
    expect(await readSwitches()).toEqual(on);

    const audit = await sql`
      select actor, roles, app_id as app, action, ok, detail->>'phase' as phase,
             detail->>'reason' as reason, detail->>'teenIntros' as on
      from network.staff_audit
      where action = 'step_switch_teen_intros' or (action = 'config' and target_id like 'teen_intros_%')
      order by id
    `;
    const steps = (actor: string) => audit.filter(row => row.action === "step_switch_teen_intros" && row.actor === actor)
      .map(({ phase, ok }) => [phase, ok]);
    expect(steps(scopedActor)).toEqual([["requested", true], ["result", false]]);
    expect(steps(safetyActor)).toEqual([["requested", true], ["result", true], ["requested", true], ["result", false]]);
    expect(steps(adminActor)).toEqual([["requested", true], ["result", true]]);
    const configs = (actor: string) => audit.filter(row => row.action === "config" && row.actor === actor)
      .map(({ app, roles, on, phase, ok, reason }) => [app, roles, on, phase, ok, reason]);
    expect(configs(scopedActor)).toEqual([["ntwrk", ["safety"], "false", null, false, "forbidden"]]);
    expect(configs(safetyActor)).toEqual([
      ...["friends", "ntwrk"].flatMap(app => ["requested", "result"].map(phase => [app, ["safety"], "false", phase, true, null])),
      ...["friends", "ntwrk"].map(app => [app, ["safety"], "true", null, false, "forbidden"]),
    ]);
    expect(configs(adminActor)).toEqual(["friends", "ntwrk"].flatMap(app =>
      ["requested", "result"].map(phase => [app, ["admin"], "true", phase, true, null])));
  } finally {
    await consoleServer?.stop();
    await http?.stop(true);
    await network.close();
    await sql.close();
    await dropTestDb();
  }
}
