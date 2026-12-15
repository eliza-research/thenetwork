import { describe, expect, test } from "vitest";
import { sortCapitalEventsForReplay } from "../src/capital.ts";

describe("net-capital-replay-tie-id", () => {
  test("net-capital-replay-tie-id", () => {
    const ev = (id: string) => ({ id, t: 1000, type: "review_completed", member: "a", items: 1 }) as never;
    expect(sortCapitalEventsForReplay([ev("b"), ev("a")]).map(e => e.id)).toEqual(["a", "b"]);
    expect(sortCapitalEventsForReplay([ev("a"), ev("b")]).map(e => e.id)).toEqual(["a", "b"]);
  });
});
