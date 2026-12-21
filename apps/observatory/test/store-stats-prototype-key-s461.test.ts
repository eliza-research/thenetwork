import { describe, expect, test } from "vitest";
import { Store, emptyCounters } from "../src/store.ts";

describe("Store stats tallies", () => {
  test("a prototype-named city, state and edge type keep their own counts", () => {
    const s = new Store(
      { mode: "real", label: "test", dataset: "test", capabilities: {} } as never,
      { now: 1_700_000_000_000, start: 0, day: 1, playing: false, speed: 1, waitingForPlayer: false },
    );
    const member = (id: string, city: string, state: string) =>
      ({ id, name: id, city, state, joined: true, minor: false, counters: emptyCounters() }) as never;
    s.upsertMember(member("m1", "__proto__", "constructor"));
    s.upsertMember(member("m2", "__proto__", "constructor"));
    s.upsertMember(member("m3", "nyc", "joined"));
    s.addEdge({ from: "m1", to: "m2", type: "__proto__", strength: 1, createdAt: 0, origin: "test" } as never);
    const stats = s.stats();
    expect(stats.byCity).toEqual(Object.fromEntries([["__proto__", 2], ["nyc", 1]]));
    expect(stats.byState).toEqual(Object.fromEntries([["constructor", 2], ["joined", 1]]));
    expect(stats.edgesByType).toEqual(Object.fromEntries([["__proto__", 1]]));
  });
});
