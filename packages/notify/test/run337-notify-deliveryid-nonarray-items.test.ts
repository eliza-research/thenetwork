import { describe, expect, test } from "vitest";
import { deliveryIdFor } from "../src/scheduler.ts";

describe("notify-deliveryid-nonarray-items", () => {
  test("notify-deliveryid-nonarray-items", () => {
    expect(() => deliveryIdFor("p1", "inb_1" as never)).toThrow(/item list/);
    expect(deliveryIdFor("p1", ["inb_2", "inb_1"])).toBe(deliveryIdFor("p1", ["inb_1", "inb_2"])); expect(deliveryIdFor("p1", ["inb_1"])).toMatch(/^ntf_/);
  });
});
