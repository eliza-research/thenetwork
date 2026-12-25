import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import type { StaffUser } from "@thenetwork/platform/staff-types";
import { handleAgentSignalReview } from "../service/agent-signals.ts";

let url: string;
let sql: SQL;

const safetyUser: StaffUser = {
  id: "staff-safety-1",
  roles: ["safety"],
  grants: [{ role: "safety", app: "friendship" }],
  via: "token",
};

describe.skipIf(!pgAvailable)("handleAgentSignalReview guards (Postgres)", () => {
  beforeAll(async () => {
    url = await migratedDb("agent_signals_guards");
    sql = new SQL({ url, max: 4 });
  }, 60_000);

  afterAll(async () => {
    if (sql) await sql.end();
    if (url) await dropDb(url);
  });

  test("GET /signals tolerates nullable valid_from and sorts dated signals ahead of null timestamps", async () => {
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id','friendship',true)`;
      await tx`insert into network.members (app_id, id, name) values ('friendship', 'm-null-vf', 'Alex')`;
      await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, valid_from)
        values
          ('friendship', 'sig-null-vf', 'm-null-vf', 'fact', 'legacy signal without timestamp', array['signal:safety_concern']::text[], 'agent_private', 'inferred', 'chat', 'proposed', null),
          ('friendship', 'sig-dated-vf', 'm-null-vf', 'fact', 'dated signal', array['signal:safety_concern']::text[], 'agent_private', 'inferred', 'chat', 'proposed', ${new Date(Date.UTC(2026, 10, 20, 12, 0))})`;
    });

    const res = await handleAgentSignalReview(
      new Request("http://127.0.0.1/apps/friendship/signals", { method: "GET" }),
      "/signals",
      {
        app: "friendship",
        user: safetyUser,
        now: () => Date.UTC(2026, 10, 20, 13, 0),
        scoped: run => sql.begin(async tx => {
          await tx`select set_config('app.app_id','friendship',true)`;
          return run(tx);
        }),
        openCases: async () => new Map(),
        ageInDoubt: async () => new Set(),
      },
    );

    expect(res?.status).toBe(200);
    const body = await res!.json() as { ok: boolean; signals: Array<{ id: string; at: number | null; kind: string }> };
    expect(body.ok).toBe(true);
    expect(body.signals.map(s => s.id)).toEqual(["sig-dated-vf", "sig-null-vf"]);
    expect(body.signals[0]!.at).toBe(Date.UTC(2026, 10, 20, 12, 0));
    expect(body.signals[1]!.at).toBeNull();
  });

  test("POST /signals/%00 rejects NUL bytes with 400 invalid_signal instead of failing in Postgres", async () => {
    const res = await handleAgentSignalReview(
      new Request("http://127.0.0.1/apps/friendship/signals/bad%00id", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "reviewed", reason: "verified by staff" }),
      }),
      "/signals/bad%00id",
      {
        app: "friendship",
        user: safetyUser,
        now: () => Date.UTC(2026, 10, 20, 13, 0),
        scoped: run => sql.begin(async tx => {
          await tx`select set_config('app.app_id','friendship',true)`;
          return run(tx);
        }),
        openCases: async () => new Map(),
        ageInDoubt: async () => new Set(),
      },
    );

    expect(res?.status).toBe(400);
    const body = await res!.json() as { ok: boolean; error: string };
    expect(body).toEqual({ ok: false, error: "invalid_signal" });
  });
});
