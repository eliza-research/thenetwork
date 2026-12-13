import { describe, expect, test } from "vitest";
import { deliveryIdFor } from "../src/scheduler.ts";
describe("deliveryIdFor collisions", () => {
  test("comma ids and duplicates do not collide or drift", () => {
    expect(deliveryIdFor("p1", ["a,b"])).not.toBe(deliveryIdFor("p1", ["a", "b"]));
    expect(deliveryIdFor("p1", ["a", "a", "b"])).toBe(deliveryIdFor("p1", ["b", "a"]));
    expect(deliveryIdFor("p1", ["a", "b"])).not.toBe(deliveryIdFor("p2", ["a", "b"]));
  });
});
