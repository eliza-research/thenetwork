import { describe, expect, test } from "vitest";
import { deliveryIdFor } from "../src/scheduler.ts";

describe("deliveryIdFor", () => {
  test("a separator inside one id does not forge another delivery", () => {
    expect(deliveryIdFor("p1", ["a,b"])).not.toBe(deliveryIdFor("p1", ["a", "b"]));
    expect(deliveryIdFor("p1\nx", ["y"])).not.toBe(deliveryIdFor("p1", ["x\ny"]));
  });

  test("the same item set in any order keeps one id", () => {
    expect(deliveryIdFor("p1", ["b", "a"])).toBe(deliveryIdFor("p1", ["a", "b"]));
    expect(deliveryIdFor("p1", ["a"])).not.toBe(deliveryIdFor("p2", ["a"]));
  });
});
