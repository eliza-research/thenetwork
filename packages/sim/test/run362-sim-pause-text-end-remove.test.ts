import { describe, expect, test } from "vitest";
import { hasPausePath } from "../src/judge/rules.ts";

describe("sim-pause-text-end-remove", () => {
  test("sim-pause-text-end-remove", () => {
    { expect(hasPausePath("text END anytime")).toBe(true); expect(hasPausePath("do not text me again")).toBe(true); expect(hasPausePath("remove me from these")).toBe(true); expect(hasPausePath("leave me alone")).toBe(true); }
    { expect(hasPausePath("reply STOP anytime")).toBe(true); expect(hasPausePath("see you Friday")).toBe(false); }
  });
});
