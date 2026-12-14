import { describe, expect, test } from "vitest";
import { teenShape } from "../src/teen.ts";

describe("sim-teen-shape-empty-ids", () => {
  test("sim-teen-shape-empty-ids", () => {
    const shape = teenShape("friends", [], { category: "social", generator: "crew", format: "small_group" } as never); expect(shape.lane).toBe(true); expect(shape.laneOk).toBe(false); const withPeer = teenShape("friends", ["a"], { category: "social", generator: "crew", format: "small_group", roles: { a: "peer" } } as never); expect(withPeer.laneOk).toBe(true);
  });
});
