// SD-281: the forget path (a member leaves or deletes everything; network runtime.ts) deletes the edges
// that name the member, and the save deletes their opportunities. Real mode reads the database again on
// each poll: what the database no longer has must leave the console state and reach the clients.
// Skipped without Postgres.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { BufferedTrajectoryWriter, DAY, HOUR, LocalFsTrajectoryBlobStore, PgTrajectoryKeyRing, PgTrajectoryManifestStore, SimClock } from "@thenetwork/core";
import { SQL } from "../../../packages/core/src/runtime/postgres.ts";
import { createServer, type ObservatoryServer } from "../src/server.ts";
import { RealSource } from "../src/sources/real.ts";
import type { ObsDelta } from "../src/types.ts";
import { dropTestDb, pgAvailable, testDb } from "./pg.ts";

describe.skipIf(!pgAvailable)("real mode after the forget path (Postgres)", () => {
  let url: string;
  let sql: SQL;
  let real: RealSource;

  beforeAll(async () => {
    url = await testDb();
    sql = new SQL(url);
    await sql.begin(async tx => {
      await tx`set local app.app_id = 'slop'`;
      await tx`insert into network.members (app_id, id, name, home_city, account_status, age, joined_at) values
        ('slop', 'sf1', 'Ada Stay', 'nyc', 'active', 30, now()), ('slop', 'sf2', 'Zed Leave', 'nyc', 'active', 31, now())`;
      await tx`insert into network.edges (app_id, from_id, to_id, type, strength, explicit) values ('slop', 'sf1', 'sf2', 'met', 0.9, false)`;
      await tx`insert into network.opportunities (app_id, id, kind, state, source, city, objective) values ('slop', 'sf-o1', 'intro', 'SCHEDULED', 'engine', 'nyc', 'coffee')`;
      await tx`insert into network.participations (app_id, opportunity_id, member_id, role, status) values ('slop', 'sf-o1', 'sf1', 'participant', 'confirmed'), ('slop', 'sf-o1', 'sf2', 'participant', 'confirmed')`;
    });
    real = new RealSource({ url, app: "slop", pollMs: 3_600_000, pushMs: 3_600_000, service: false });
    await real.init();
  }, 120_000);

  afterAll(async () => {
    await real?.dispose();
    await sql?.close();
    await dropTestDb();
  });

  test("only the member named in a current grant can disclose a real trajectory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "obs-private-trace-"));
    const masterKey = "synthetic-local-master-key".repeat(2);
    const clock = new SimClock(real.state().clock.now);
    let server: ObservatoryServer | undefined;
    try {
      vi.stubEnv("TRAJECTORY_DIR", dir);
      vi.stubEnv("TRAJECTORY_STORAGE", "local");
      vi.stubEnv("TRAJECTORY_MASTER_KEY", masterKey);
      vi.stubEnv("PLATFORM_ENV", "dev");
      const writer = new BufferedTrajectoryWriter({
        blobStore: new LocalFsTrajectoryBlobStore(dir), manifestStore: new PgTrajectoryManifestStore(sql),
        keyRing: new PgTrajectoryKeyRing({ sql, masterKey, clock }), workerId: "test", flushIntervalMs: 0, clock,
      });
      for (const id of ["sf1", "sf2"]) {
        writer.record({ schemaVersion: 1, app: "slop", kind: "llm", name: "question", status: "ok",
          startedAt: clock.now(), durationMs: 1, traceId: id, spanId: id, entityType: "member", entityId: id,
          personId: id === "sf1" ? "11111111-1111-4111-8111-111111111111" : "22222222-2222-4222-8222-222222222222",
          payload: { prompt: `private question from ${id}` } });
      }
      await writer.flush();
      writer.record({ schemaVersion: 1, app: "slop", kind: "llm", name: "reply", status: "ok",
        startedAt: clock.now() + 1, durationMs: 1, traceId: "sf1", spanId: "followup", entityType: "member", entityId: "sf1",
        personId: "11111111-1111-4111-8111-111111111111", payload: { prompt: "followup from sf1" } });
      await writer.shutdown();
      const token = "local-trajectories-test-credential".repeat(2);
      server = await createServer({ port: 0, mode: "real", development: false, platformEnv: "dev",
        tokens: `safety:${token}`, real: { url, service: false, pollMs: 3_600_000 }, audit: { url }, clock });
      const request = (path: string, init: RequestInit = {}) => fetch(server!.url + path, {
        ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      });
      const read = async (id: string) => {
        const response = await request(`/api/trajectories/${id}?app=slop&decrypt=1&memberId=sf1`);
        expect(response.status).toBe(200);
        return response.text();
      };
      const list = await request("/api/trajectories?app=slop&limit=1");
      expect(await list.json()).toMatchObject({ traces: [{ traceId: "sf1", spanCount: 2 }] });
      expect(JSON.parse(await read("sf1"))).toMatchObject({ manifest: { spanCount: 2 } });
      expect(await read("sf1")).not.toContain("private question");
      const grant = await request("/api/reveal?app=slop", { method: "POST",
        body: JSON.stringify({ memberId: "sf1", reason: "Check reported conversation", minutes: 5 }) });
      expect(grant.status).toBe(200);
      expect(await read("sf1")).toContain("private question from sf1");
      expect(await read("sf1")).toContain("followup from sf1");
      expect(await read("sf2")).not.toContain("private question");
      clock.advance(300_000);
      expect(await read("sf1")).not.toContain("private question");
    } finally {
      await server?.stop();
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("funnel counts the observed day 30 reply without adding web visits or onboarding", async () => {
    await sql.begin(async tx => {
      await tx`set local app.app_id = 'slop'`;
      await tx`update network.members set joined_at = now() - interval '35 days' where app_id = 'slop' and id = 'sf1'`;
      await tx`insert into network.messages (app_id, id, member_id, direction, body, ts)
        select app_id, 'observed-return', id, 'inbound', 'hello', joined_at + interval '722 hours'
        from network.members where app_id = 'slop' and id = 'sf1'`;
    });
    expect((await real.control({ type: "refresh" })).ok).toBe(true);
    const { steps } = await real.analyticsFunnel({});
    expect(Object.fromEntries(steps.map(step => [step.stage, step.count]))).toMatchObject({
      site_visit: 0, onboarding_completed: 0, retained_d30: 1, first_proposal: 0, first_irl_meeting: 0,
    });
    const fromMs = real.state().members.find(m => m.id === "sf1")!.joinedAt! + 30 * DAY + HOUR;
    const filtered = await real.analyticsFunnel({ fromMs });
    expect(filtered.steps.find(step => step.stage === "retained_d30")?.count).toBe(1);
  });

  test("first proposal requires an approved and delivered proactive invitation to the recipient", async () => {
    const count = async () => {
      expect((await real.control({ type: "refresh" })).ok).toBe(true);
      return (await real.analyticsFunnel({})).steps.find(step => step.stage === "first_proposal")?.count;
    };
    try {
      await sql.begin(async tx => {
        await tx`set local app.app_id = 'slop'`;
        await tx`insert into network.review_items(app_id, opportunity_id, queued_at, deadline)
          values ('slop', 'sf-o1', now(), now() + interval '1 day')`;
        await tx`insert into network.messages (app_id, id, member_id, opportunity_id, direction, type, body, ts, proactive, status) values
          ('slop', 'invite', 'sf1', 'sf-o1', 'outbound', 'probe', 'available?', now(), true, 'delivered'),
          ('slop', 'reply', 'sf2', 'sf-o1', 'outbound', 'probe', 'thanks', now(), false, 'delivered'),
          ('slop', 'booking', 'sf2', 'sf-o1', 'outbound', 'proposal', 'booked', now(), true, 'delivered'),
          ('slop', 'dry', 'sf2', 'sf-o1', 'outbound', 'plan_probe', 'available?', now(), true, 'dry_run')`;
      });
      expect(await count()).toBe(0);
      await sql.begin(async tx => {
        await tx`set local app.app_id = 'slop'`;
        await tx`update network.review_items set decision='approve', approver='judge', decided_at=queued_at
          where app_id='slop' and opportunity_id='sf-o1'`;
      });
      expect(await count()).toBe(1);
    } finally {
      await sql.begin(async tx => {
        await tx`set local app.app_id = 'slop'`;
        await tx`delete from network.messages where app_id = 'slop' and opportunity_id='sf-o1'`;
        await tx`delete from network.review_items where app_id = 'slop' and opportunity_id='sf-o1'`;
      });
    }
  });

  test("an edge and an opportunity the forget path deleted leave the state, and clients are told", async () => {
    let st = real.state();
    expect(st.edges.map(e => [e.from, e.to])).toEqual([["sf1", "sf2"]]);
    expect(st.opportunities.map(o => o.id)).toEqual(["sf-o1"]);
    const deltas: ObsDelta[] = [];
    const off = real.subscribe(d => deltas.push(d));
    // The forget path for sf2 (runtime.ts): edges and opportunities that name them go; the member row keeps the id.
    await sql.begin(async tx => {
      await tx`set local app.app_id = 'slop'`;
      await tx`delete from network.participations where app_id = 'slop' and opportunity_id = 'sf-o1'`;
      await tx`delete from network.opportunities where app_id = 'slop' and id = 'sf-o1'`;
      await tx`delete from network.edges where app_id = 'slop' and (from_id = 'sf2' or to_id = 'sf2')`;
      await tx`update network.members set name = null, home_city = null, account_status = 'removed', age = null, joined_at = null where app_id = 'slop' and id = 'sf2'`;
    });
    expect((await real.control({ type: "refresh" })).ok).toBe(true);
    off();
    st = real.state();
    expect(st.edges).toEqual([]);
    expect(st.opportunities).toEqual([]);
    expect(st.members.map(m => m.id)).toEqual(["sf1"]);
    expect(await real.member("sf2")).toBeUndefined();
    const remaining = await sql`select id from network.members where app_id = 'slop' and account_status = 'removed'`;
    expect(remaining.map(row => row.id)).toEqual(["sf2"]);
    expect(JSON.stringify(st)).not.toContain("Zed");
    // Clients hold the old edge: the delta tells them to read the full state again.
    expect(deltas.at(-1)!.reset).toBe(true);
  });
});
