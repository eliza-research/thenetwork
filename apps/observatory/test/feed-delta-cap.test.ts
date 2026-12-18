import { describe, expect, test } from "vitest";
import { FEED_LIMIT, Store } from "../src/store.ts";
import type { ClockInfo, EnvInfo } from "../src/types.ts";

function store(): Store {
  const env = { mode: "game", label: "test", dataset: "test", capabilities: {} } as unknown as EnvInfo;
  const clock: ClockInfo = { now: 0, start: 0, day: 1, playing: false, speed: 1, waitingForPlayer: false };
  return new Store(env, clock);
}

describe("observatory feed delta", () => {
  test("a burst between deltas does not grow the pending delta past the feed limit", () => {
    const s = store();
    for (let i = 0; i < FEED_LIMIT * 3; i++) {
      s.pushFeed({ t: i, kind: "engine", text: `item ${i}` });
    }
    const delta = s.takeDelta();
    expect(delta.feed).toBeDefined();
    expect(delta.feed!.length).toBeLessThanOrEqual(FEED_LIMIT * 1.25);
    // The newest items are the ones kept, matching the snapshot feed.
    expect(delta.feed!.at(-1)!.text).toBe(`item ${FEED_LIMIT * 3 - 1}`);
    expect(s.snapshot().feed.at(-1)!.text).toBe(`item ${FEED_LIMIT * 3 - 1}`);
  });

  test("a small burst still delivers every item", () => {
    const s = store();
    s.pushFeed({ t: 0, kind: "engine", text: "one" });
    s.pushFeed({ t: 1, kind: "engine", text: "two" });
    expect(s.takeDelta().feed!.map(f => f.text)).toEqual(["one", "two"]);
  });
});
