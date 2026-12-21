import { describe, expect, test } from "vitest";
import { Store } from "../src/store.ts";

const store = () => new Store(
  { mode: "real", label: "test", dataset: "test", capabilities: {} } as never,
  { now: 1_700_000_000_000, start: 0, day: 1, playing: false, speed: 1, waitingForPlayer: false },
);
const request = { id: "r1", memberId: "m1", kind: "people", category: "x", label: "a social request", outcome: "open", tries: 0, openedAt: 1, ageHours: 0 } as never;

describe("Store delta requests", () => {
  test("a changed request list rides the next delta, then is not resent", () => {
    const s = store();
    s.setRequests([request]);
    expect(s.takeDelta().requests).toEqual([request]);
    expect(s.takeDelta().requests).toBeUndefined();
  });
  test("an unchanged request list does not dirty the delta", () => {
    const s = store();
    s.setRequests([request]);
    s.takeDelta();
    s.setRequests([{ ...(request as object) }] as never);
    expect(s.hasChanges()).toBe(false);
  });
});
