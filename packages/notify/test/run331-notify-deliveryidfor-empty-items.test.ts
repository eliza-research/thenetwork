import { describe, expect, test } from "vitest";
import { deliveryIdFor } from "../src/scheduler.ts";

describe("notify-deliveryidfor-empty-items", () => {
  test("notify-deliveryidfor-empty-items", () => {
    expect(() => deliveryIdFor("p1", [])).toThrow(/item id/); expect(() => deliveryIdFor("", ["inb_1"])).toThrow(/person/); expect(() => deliveryIdFor("p1", "inb_1" as never)).toThrow(/item id/);
    expect(deliveryIdFor("p1", ["inb_2", "inb_1"])).toBe(deliveryIdFor("p1", ["inb_1", "inb_2"])); expect(deliveryIdFor("p1", ["inb_1"])).toMatch(/^ntf_[0-9a-f]{20}$/);
  });
});
