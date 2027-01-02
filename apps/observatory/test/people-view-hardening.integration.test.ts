import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import { PeopleView } from "../src/people.ts";
import { createServer } from "../src/server.ts";
import type { AuditSink } from "../src/staff.ts";
import type { AuditEntry, PersonAppPanel, PersonSummary } from "../src/types.ts";
import { dropDb, migratedDb, pgAvailable } from "../../../packages/db/test/pg.ts";

const T = 120_000;
const long = (t: string) => t.padEnd(32, "-0123456789abcdef");
const spec = (s: string) => s.split(",").map(p => {
  const i = p.lastIndexOf(":");
  return `${p.slice(0, i)}:${long(p.slice(i + 1))}`;
}).join(",");

describe.skipIf(!pgAvailable)("PeopleView and /api/person/* hardening", () => {
  let url: string;
  let sql: SQL;

  const P_SHARD = "11111111-1111-4111-8111-111111111111";
  const P_RECYCLED = "22222222-2222-4222-8222-222222222222";

  beforeAll(async () => {
    url = await migratedDb("people_view_hardening");
    sql = new SQL({ url, max: 4 });

    await sql.begin(async tx => {
      await tx`set local app.app_id = 'ntwrk'`;
      await tx`insert into network.members (id, name, home_city, account_status, age, joined_at)
        values ('n1', 'Alex Ntwrk', 'nyc', 'active', 30, now())`;
      const ntwrkShardA = {
        matchingEnabled: false,
        deferred: [],
        trust: [{ id: "n1", level: "hold" }, null],
        cases: [
          { id: "case-dup", memberId: "n1", opened: 1000, level: "hold", status: "held", events: [] },
          null,
        ],
        counters: {},
        gateReasons: {},
        members: [],
      };
      const ntwrkShardB = {
        matchingEnabled: false,
        deferred: [],
        // Later shard has a weaker trust level ("ok") and an unknown string; neither may downgrade "hold".
        trust: [{ id: "n1", level: "ok" }, { id: "n1", level: "bogus" }],
        cases: [
          { id: "case-dup", memberId: "n1", opened: 1000, level: "hold", status: "held", events: [] },
        ],
        counters: {},
        gateReasons: {},
        members: [],
      };
      await tx`insert into network.network_state (id, version, state)
        values ('ntwrk:nyc', 1, ${ntwrkShardA}::jsonb), ('ntwrk:sf', 1, ${ntwrkShardB}::jsonb)`;
    });

    await sql.begin(async tx => {
      await tx`set local app.app_id = 'love'`;
      await tx`insert into network.members (id, name, home_city, account_status, age, joined_at)
        values ('l1', 'Sam Love', 'nyc', 'active', 29, now()), ('l2', 'Recycled Love', 'nyc', 'active', 31, now())`;
      const loveShardA = {
        matchingEnabled: false,
        deferred: [],
        trust: [{ id: "l1", level: "hold" }, { id: "l2", level: "ok" }],
        cases: [{ id: "love-c1", memberId: "l1", opened: 2000, level: "hold", status: "held", events: [] }],
        counters: {},
        gateReasons: {},
        members: [],
      };
      const loveShardB = {
        matchingEnabled: false,
        deferred: [],
        trust: [{ id: "l1", level: "ok" }],
        cases: [{ id: "love-c1", memberId: "l1", opened: 2000, level: "hold", status: "held", events: [] }],
        counters: {},
        gateReasons: {},
        members: [],
      };
      await tx`insert into network.network_state (id, version, state)
        values ('love:nyc', 1, ${loveShardA}::jsonb), ('love:sf', 1, ${loveShardB}::jsonb)`;
    });

    await sql`insert into platform.people (id, lowest_age) values (${P_SHARD}, 29), (${P_RECYCLED}, 31)`;
    await sql`insert into platform.memberships (app_id, person_id, member_id, state, review, joined_at) values
      ('ntwrk', ${P_SHARD}, 'n1', 'active', null, now()),
      ('love', ${P_SHARD}, 'l1', 'active', null, now()),
      ('love', ${P_RECYCLED}, 'l2', 'active', 'recycled_number', now())`;
  }, T);

  afterAll(async () => {
    await sql?.close();
    if (url) await dropDb(url);
  });

  test("multi-shard states preserve the strictest trust level and deduplicate cases", async () => {
    const pv = new PeopleView(url);
    try {
      const summary = await pv.summary(P_SHARD);
      expect(summary).toBeDefined();
      expect(summary!.memberships).toMatchObject([{ app: "ntwrk", state: "active", hold: true }]);
      expect(summary!.holds).toContainEqual({ app: "ntwrk", level: "hold" });
      expect(summary!.holds).toContainEqual({ app: "*", level: "restricted" });

      const ntwrkPanel = await pv.panel(P_SHARD, "ntwrk");
      expect(ntwrkPanel).toBeDefined();
      expect(ntwrkPanel!.trust).toBe("hold");
      expect(ntwrkPanel!.cases.map(c => c.id)).toEqual(["case-dup"]);

      const lovePanel = await pv.panel(P_SHARD, "love");
      expect(lovePanel).toBeDefined();
      expect(lovePanel!.trust).toBe("hold");
      expect(lovePanel!.cases.map(c => c.id)).toEqual(["love-c1"]);
    } finally {
      await pv.close();
    }
  }, T);

  test("private app recycled_number review surfaces as restricted hold without naming the private app", async () => {
    const pv = new PeopleView(url);
    try {
      const summary = await pv.summary(P_RECYCLED);
      expect(summary).toBeDefined();
      expect(summary!.memberships).toEqual([]);
      expect(summary!.holds).toEqual([{ app: "*", level: "restricted" }]);
      expect(JSON.stringify({ ...summary, privateApps: [] })).not.toContain("love");
    } finally {
      await pv.close();
    }
  }, T);

  test("non-string reason, stale mode header, and malformed member lookup are refused before audit", async () => {
    const rows: AuditEntry[] = [];
    const sink: AuditSink = {
      kind: "file",
      async write(e) { rows.push(e); },
      async list() { return rows.slice().reverse(); },
      async close() {},
    };
    const dir = await mkdtemp(join(tmpdir(), "obs-people-hardening-"));
    const obs = await createServer({
      port: 0,
      development: false,
      mode: "real",
      tokens: spec("admin:ad,cross_app_safety@*:cx"),
      audit: sink,
      lab: { dir: join(dir, "lab") },
      real: { url, pollMs: 3_600_000, pushMs: 3_600_000, service: false },
      peopleUrl: url,
      mockServicesUrl: false,
    });
    const call = (tok: string, path: string, init: RequestInit = {}) => fetch(obs.url + path, {
      ...init,
      headers: {
        authorization: `Bearer ${long(tok)}`,
        "content-type": "application/json",
        ...(init.headers as Record<string, string> | undefined),
      },
    });
    try {
      // Non-string reason objects/arrays must NOT coerce to "[object Object]" and bypass PERSON_REASON_MIN.
      const before = rows.length;
      const objReason = await call("cx", `/api/person/${P_SHARD}/open`, {
        method: "POST",
        body: JSON.stringify({ app: "love", reason: { sneaky: true } }),
      });
      expect(objReason.status).toBe(400);
      expect(await objReason.json()).toMatchObject({ code: "reason_required" });

      const arrReason = await call("cx", `/api/person/${P_SHARD}/open`, {
        method: "POST",
        body: JSON.stringify({ app: "love", reason: ["a", "b", "c", "d"] }),
      });
      expect(arrReason.status).toBe(400);
      expect(await arrReason.json()).toMatchObject({ code: "reason_required" });

      // Non-string reason on /api/member/:id/photos must also be rejected.
      const photoObjReason = await call("ad", "/api/member/l1/photos?app=love", {
        method: "POST",
        body: JSON.stringify({ reason: { bypass: true } }),
      });
      expect(photoObjReason.status).toBe(400);
      expect(await photoObjReason.json()).toMatchObject({ code: "reason_required" });

      // Stale X-Observatory-Mode header on /api/person/:id/open must be refused with 409 mode_changed.
      const staleMode = await call("cx", `/api/person/${P_SHARD}/open`, {
        method: "POST",
        headers: { "x-observatory-mode": "game" },
        body: JSON.stringify({ app: "love", reason: "safety review 99" }),
      });
      expect(staleMode.status).toBe(409);
      expect(await staleMode.json()).toMatchObject({ code: "mode_changed" });

      // Control characters / overly long member id in /api/person/lookup refused before audit.
      const badLookup = await call("cx", `/api/person/lookup?app=ntwrk&member=${encodeURIComponent("n1\r\ninjected")}`);
      expect(badLookup.status).toBe(400);

      // None of the rejected requests wrote an audit entry.
      expect(rows.length).toBe(before);

      // Valid request still succeeds and returns strict multi-shard trust + deduplicated cases.
      const ok = await call("ad", `/api/person/${P_SHARD}/open`, {
        method: "POST",
        headers: { "x-observatory-mode": "real" },
        body: JSON.stringify({ app: "love", reason: "safety review 99" }),
      });
      expect(ok.status).toBe(200);
      const panel = await ok.json() as PersonAppPanel;
      expect(panel).toMatchObject({ app: "love", memberId: "l1", trust: "hold", cases: [{ id: "love-c1" }] });
      const sumRes = await call("cx", `/api/person/${P_RECYCLED}`);
      expect(sumRes.status).toBe(200);
      const sum = await sumRes.json() as PersonSummary;
      expect(sum.holds).toEqual([{ app: "*", level: "restricted" }]);
    } finally {
      await obs.stop();
      await rm(dir, { recursive: true, force: true });
    }
  }, T);
});
