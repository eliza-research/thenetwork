import { describe, expect, test } from "vitest";
import { deliveryIdFor } from "../src/scheduler.ts";

describe("notify-deliveryid-person-newline", () => {
  test("notify-deliveryid-person-newline", () => {
    { expect(deliveryIdFor("a\nb", ["c"])).not.toBe(deliveryIdFor("a", ["b\nc"])); }
    { expect(deliveryIdFor("p1", ["inb_2", "inb_1"])).toBe(deliveryIdFor("p1", ["inb_1", "inb_2"])); }
  });
});
