import { describe, expect, test } from "vitest";
import { deliveryIdFor } from "../src/scheduler.ts";

describe("notify-deliveryid-separator", () => {
  test("notify-deliveryid-separator", async () => {
    expect(deliveryIdFor("p1", ["inb_1,inb_2"])).not.toBe(deliveryIdFor("p1", ["inb_1", "inb_2"]));
    expect(deliveryIdFor("p1", ["inb_2", "inb_1", "inb_1"])).toBe(deliveryIdFor("p1", ["inb_1", "inb_2"]));
    expect(deliveryIdFor("p1", ["inb_1"])).not.toBe(deliveryIdFor("p2", ["inb_1"]));
  });
});
