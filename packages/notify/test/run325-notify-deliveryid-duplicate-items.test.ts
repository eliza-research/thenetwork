import { describe, expect, test } from "vitest";
import { deliveryIdFor } from "../src/scheduler.ts";

describe("notify-deliveryid-duplicate-items", () => {
  test("notify-deliveryid-duplicate-items", () => {
    expect(deliveryIdFor("p1", ["inb_2", "inb_1", "inb_1"])).toBe(deliveryIdFor("p1", ["inb_1", "inb_2"]));
    expect(deliveryIdFor("p1", ["inb_1"])).not.toBe(deliveryIdFor("p1", ["inb_1", "inb_2"]));
  });
});
