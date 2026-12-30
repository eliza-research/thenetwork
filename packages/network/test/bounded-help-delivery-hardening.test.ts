import { describe, expect, it } from "vitest";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import {
  homeHelpNoticeId,
  lockHomeHelpNoticeRoster,
  queueReviewedHomeHelp,
  reconcileHomeHelpDelivery,
  stageApprovedHomeHelp,
} from "../service/bounded-home-help-delivery.ts";
import { BlooioAdapter } from "../service/channel.ts";
import type { BoundedHomeHelpConsent } from "../src/bounded-home-help-consent.ts";
import type { NetworkRuntime } from "../service/runtime.ts";

describe("bounded-home-help-delivery input, UUID, empty-homes, and timestamp guards", () => {
  it("homeHelpNoticeId handles non-string and invalid UUID inputs cleanly", () => {
    expect(homeHelpNoticeId(null as unknown as string)).toBeUndefined();
    expect(homeHelpNoticeId("home-help-consent:not-a-uuid")).toBeUndefined();
    expect(homeHelpNoticeId("home-help-consent:11111111-1111-4111-8111-111111111111"))
      .toBe("11111111-1111-4111-8111-111111111111");
  });

  it("lockHomeHelpNoticeRoster and reconcileHomeHelpDelivery skip SQL on invalid UUID, blank recipient, or bad revision", async () => {
    let sqlCalls = 0;
    const fakeTx = (async () => {
      sqlCalls += 1;
      return [];
    }) as unknown as SQL;
    const store = { recordSentById: async () => true } as unknown as BoundedHomeHelpConsent;

    await lockHomeHelpNoticeRoster(fakeTx, "ntwrk", "not-a-uuid", "m1");
    await lockHomeHelpNoticeRoster(fakeTx, "ntwrk", "11111111-1111-4111-8111-111111111111", "   ");
    await reconcileHomeHelpDelivery(fakeTx, store, "ntwrk", "   ");
    await reconcileHomeHelpDelivery(fakeTx, store, "ntwrk", undefined, { app: "ntwrk", id: "bad-id", revision: 1 });
    await reconcileHomeHelpDelivery(fakeTx, store, "ntwrk", undefined, {
      app: "ntwrk",
      id: "11111111-1111-4111-8111-111111111111",
      revision: 1.5,
    });
    expect(sqlCalls).toBe(0);
  });

  it("stageApprovedHomeHelp and queueReviewedHomeHelp fail closed on non-finite timestamps and empty homes", async () => {
    let scopedCalls = 0;
    const blooio = Object.create(BlooioAdapter.prototype) as BlooioAdapter;
    const fakeRt = {
      app: { id: "ntwrk" },
      adapter: blooio,
      scoped: async () => {
        scopedCalls += 1;
        return [];
      },
    } as unknown as NetworkRuntime;
    const store = { stage: async () => true } as unknown as BoundedHomeHelpConsent;

    await stageApprovedHomeHelp(fakeRt, store, Number.NaN);
    await stageApprovedHomeHelp(fakeRt, store, Number.POSITIVE_INFINITY);
    await queueReviewedHomeHelp(fakeRt, store, [], Date.UTC(2026, 11, 21, 19, 0, 0));
    await queueReviewedHomeHelp(fakeRt, store, ["   ", ""], Date.UTC(2026, 11, 21, 19, 0, 0));
    await queueReviewedHomeHelp(fakeRt, store, ["nyc"], Number.NaN);
    expect(scopedCalls).toBe(0);
  });
});
