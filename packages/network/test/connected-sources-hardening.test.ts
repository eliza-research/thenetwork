import { describe, expect, test } from "vitest";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { ConnectedSourcesService } from "../service/connected-sources.ts";

const PERSON_ID = "11111111-2222-4333-8444-555555555555";
const BATCH_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const SUG_1 = "10000000-0000-4000-8000-000000000001";
const SUG_2 = "10000000-0000-4000-8000-000000000002";
const SOURCE_ID = "20000000-0000-4000-8000-000000000001";

describe("connected-sources hardening", () => {
  test("decideSuggestionBatch validates all decisions before performing any DB writes and catches synchronous onFactsAccepted throws", async () => {
    const writes: string[] = [];
    const now = Date.UTC(2026, 11, 22, 2, 0, 0);

    const makeSql = () => {
      const tx = Object.assign(
        async (strings: TemplateStringsArray) => {
          const q = strings.join("?").trim().replace(/\s+/g, " ");
          if (q.startsWith("select set_config")) return [];
          if (q.startsWith("select * from platform.profile_suggestion_batches")) {
            return [{
              id: BATCH_ID,
              person_id: PERSON_ID,
              member_id: "m1",
              app_id: "ntwrk",
              revision: 1,
              expires_at: new Date(now + 60_000),
            }];
          }
          if (q.startsWith("select * from platform.profile_suggestions")) {
            return [{
              id: SUG_1,
              status: "proposed",
              kind: "interest",
              value: "Pottery",
              tags: ["pottery"],
              privacy_scope: "matchable",
              source: "google_calendar",
              confidence: 0.9,
              observed_at: new Date(now - 10_000),
            }];
          }
          if (q.startsWith("insert into network.facets") || q.startsWith("update platform.profile_suggestions") || q.startsWith("update platform.profile_suggestion_batches")) {
            writes.push(q);
            return [];
          }
          return [];
        },
        { array: (x: unknown[]) => x },
      );
      return {
        begin: async <T>(fn: (t: typeof tx) => Promise<T>) => fn(tx),
      } as unknown as SQL;
    };

    const svc = new ConnectedSourcesService({
      sql: makeSql(),
      env: {},
      now: () => now,
      onFactsAccepted: () => {
        throw new Error("sync hook boom");
      },
    });

    const bad = await svc.decideSuggestionBatch(PERSON_ID, "ntwrk", {
      batchId: BATCH_ID,
      revision: 1,
      decisions: [
        { suggestionId: SUG_1, action: "accept" },
        { suggestionId: SUG_2, action: "reject" },
      ],
    });
    expect(bad).toEqual({ ok: false, error: "invalid" });
    expect(writes).toHaveLength(0);

    const ok = await svc.decideSuggestionBatch(PERSON_ID, "ntwrk", {
      batchId: BATCH_ID,
      revision: 1,
      decisions: [{ suggestionId: SUG_1, action: "accept" }],
    });
    expect(ok).toEqual({ ok: true, accepted: [SUG_1], rejected: [] });
    expect(writes.length).toBeGreaterThan(0);
  });

  test("disconnectSource executes source revocation and derived batch deletion inside one transaction", async () => {
    let beginCount = 0;
    const opsInTx: string[] = [];
    const now = Date.UTC(2026, 11, 22, 2, 0, 0);

    const tx = async (strings: TemplateStringsArray) => {
      const q = strings.join("?").trim().replace(/\s+/g, " ");
      opsInTx.push(q);
      if (q.startsWith("update platform.connected_sources")) {
        return [{
          id: SOURCE_ID,
          person_id: PERSON_ID,
          provider: "google",
          cloud_connection_id: "conn-1",
          scopes: ["google.calendar.read"],
          sync_mode: "continuous_proposals",
          status: "revoked",
          created_at: new Date(now - 60_000),
          updated_at: new Date(now),
          last_synced_at: null,
          revoked_at: new Date(now),
        }];
      }
      return [];
    };

    const sql = Object.assign(
      async () => {
        throw new Error("disconnectSource must run revocation inside sql.begin transaction");
      },
      {
        begin: async <T>(fn: (t: typeof tx) => Promise<T>) => {
          beginCount += 1;
          return fn(tx);
        },
      },
    ) as unknown as SQL;

    const svc = new ConnectedSourcesService({ sql, env: {}, now: () => now });
    const ok = await svc.disconnectSource(PERSON_ID, SOURCE_ID, true);
    expect(ok).toBe(true);
    expect(beginCount).toBe(1);
    expect(opsInTx.some(q => q.startsWith("update platform.connected_sources"))).toBe(true);
    expect(opsInTx.some(q => q.startsWith("delete from platform.profile_suggestion_batches"))).toBe(true);
  });
});
