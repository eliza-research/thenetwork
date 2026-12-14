import { describe, expect, test } from "vitest";
import { publicEvents } from "../src/snapshot.ts";

const member = (id: string) => ({ id, homeCity: "sf", age: 30 });
const facet = (memberId: string, tag: string) => ({ memberId, kind: "interest", tags: [tag] });
const snap = (facets: unknown[]) => ({
  now: 0,
  members: [member("m1"), member("m2"), member("m3")],
  facets,
}) as never;

describe("publicEvents interest counting", () => {
  test("one member's repeated interest counts once", () => {
    const events = publicEvents(snap([
      facet("m1", "chess"), facet("m1", "chess"), facet("m1", "chess"),
      facet("m2", "go"), facet("m3", "go"),
    ]), 1);
    expect(events[0]?.title).toBe("go night");
  });

  test("distinct members still decide the listing", () => {
    const events = publicEvents(snap([
      facet("m1", "chess"), facet("m2", "chess"), facet("m3", "go"),
    ]), 1);
    expect(events[0]?.title).toBe("chess night");
  });
});
