import { describe, expect, test } from "vitest";
import { deliveryIdFor } from "../src/scheduler.ts";

describe("notify-deliveryid-padded-items", () => {
  test("notify-deliveryid-padded-items", () => {
    { expect(deliveryIdFor("p1", [" inb_1 "])).toBe(deliveryIdFor("p1", ["inb_1"])); }
    { expect(deliveryIdFor("p1", ["inb_2"])).not.toBe(deliveryIdFor("p1", ["inb_1"])); }
    { expect(deliveryIdFor("p1", ["inb_1", " inb_1 "])).toBe(deliveryIdFor("p1", ["inb_1"])); }
    { expect(deliveryIdFor("p1", [" "])).toBe(deliveryIdFor("p1", [])); }
  });
});
