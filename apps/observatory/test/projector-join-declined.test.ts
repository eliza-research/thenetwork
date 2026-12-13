import { expect, test } from "vitest";
import { UNDER_MIN_AGE_DECLINE } from "@thenetwork/core";
import { APPS } from "../src/apps.ts";
import { Projector } from "../src/projector.ts";
import { emptyCounters, Store } from "../src/store.ts";

test("a join decline marks the member declined for every app and language wording", () => {
  const start = 1_760_000_000_000;
  const store = new Store({
    mode: "game", label: "Synthetic", dataset: "Synthetic",
    capabilities: { canStep: true, canIntervene: true, hiddenTruth: true, readOnly: false },
  }, { now: start, start, day: 1, playing: false, speed: 0, waitingForPlayer: false });
  const cases = [
    ["ntwrk-en", UNDER_MIN_AGE_DECLINE],
    ["friends-en", APPS.friends.brand.underAge],
    ["slop-en", APPS.slop.brand.underAge],
    ["peon-en", APPS.peon.brand.underAge],
    ["ntwrk-es", APPS.ntwrk.brand.underAgeEs!],
    ["friends-es", APPS.friends.brand.underAgeEs!],
  ] as const;
  for (const [id] of cases) {
    store.upsertMember({ id, name: id, city: "nyc", joined: true, minor: false, state: "normal", counters: emptyCounters() });
  }
  const projector = new Projector(store);
  let t = start;
  for (const [memberId, body] of cases) {
    projector.apply({
      t: ++t, type: "message",
      msg: { id: `decline-${memberId}`, direction: "outbound", ts: t, memberId, body, status: "delivered" },
    });
    projector.apply({ t: ++t, type: "network_log", kind: "join_declined", detail: { reason: "under_min_age" } });
  }
  for (const [id] of cases) {
    expect(store.member(id), id).toMatchObject({ minor: true, declined: true });
  }
});
