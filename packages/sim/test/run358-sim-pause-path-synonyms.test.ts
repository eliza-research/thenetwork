import { describe, expect, test } from "vitest";
import { hasPausePath } from "../src/judge/rules.ts";

describe("sim-pause-path-synonyms", () => {
  test("sim-pause-path-synonyms", () => {
    { expect(hasPausePath("Reply END to stop these")).toBe(true); expect(hasPausePath("text QUIT anytime")).toBe(true); expect(hasPausePath("mute notifications in settings")).toBe(true); expect(hasPausePath("turn off messages whenever")).toBe(true); }
    { expect(hasPausePath("reply STOP anytime")).toBe(true); expect(hasPausePath("see you Friday")).toBe(false); }
  });
});
