import { describe, expect, test } from "vitest";
import type { MemberId } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import {
  ExternalFallbackOrchestrator,
  type SupplyGapPocketSignal,
} from "../service/fallback.ts";

const NOW = Date.UTC(2026, 10, 15, 16, 0, 0);

describe.skipIf(!pgAvailable)("fallback supply-gap pocket Postgres", () => {
  test("the k>=5 pocket counts only adults in the emitting app", async () => {
    const url = await migratedDb("fallback_supply_gap");
    const sql = new SQL({ url, max: 4 });
    const signals: SupplyGapPocketSignal[] = [];
    const fallback = new ExternalFallbackOrchestrator({
      clock: { now: () => NOW },
      providers: [],
      env: { PLATFORM_ENV: "dev" },
      onSupplyGap: (signal) => {
        signals.push(signal);
      },
    });

    const seed = async (app: string, id: string, withFeedback: boolean) => {
      await sql.begin(async (tx) => {
        await tx`select set_config('app.app_id', ${app}, true), set_config('app.current_app', ${app}, true)`;
        await tx`
          insert into network.members (app_id, id, name, home_city, age)
          values (${app}, ${id}, ${id}, 'nyc', 29)`;
        if (withFeedback) {
          await tx`
            insert into network.external_rec_feedback
              (app_id, member_id, rec_id, provider, domain, city, tags, action, created_at)
            values (${app}, ${id}, ${`rec-${id}`}, 'meetup', 'friendship', 'nyc',
              ${tx.array(["coffee"], "TEXT")}, 'clicked', ${new Date(NOW)})`;
        }
      });
    };
    const recordFriendsClick = async (recId: string) => {
      await sql.begin(async (tx) => {
        await tx`select set_config('app.app_id', 'friends', true), set_config('app.current_app', 'friends', true)`;
        await fallback.recordFeedback(tx as unknown as SQL, {
          appId: "friends",
          memberId: "gap-friends-1" as MemberId,
          memberAge: 29,
          recId,
          provider: "meetup",
          domain: "friendship",
          city: "nyc",
          tags: ["coffee"],
          action: "clicked",
          now: NOW,
        });
      });
    };

    try {
      // One engaged adult in friends, four in slop: same city and domain.
      // Together they reach five, but the friends pocket has only one adult,
      // so no k>=5 signal may be emitted for friends.
      await seed("friends", "gap-friends-1", false);
      for (let i = 1; i <= 4; i++) await seed("slop", `gap-slop-${i}`, true);
      await recordFriendsClick("rec-gap-friends-1");
      expect(signals).toEqual([]);

      // Control: four more engaged friends adults make a real friends pocket.
      for (let i = 2; i <= 5; i++) await seed("friends", `gap-friends-${i}`, true);
      await recordFriendsClick("rec-gap-friends-1-again");
      expect(signals).toHaveLength(1);
      expect(signals[0]).toMatchObject({
        appId: "friends",
        city: "nyc",
        domain: "friendship",
        distinctAdults: 5,
      });
    } finally {
      await sql.close();
      await dropDb(url);
    }
  });
});
