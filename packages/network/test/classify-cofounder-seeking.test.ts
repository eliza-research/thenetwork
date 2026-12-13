import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";
describe("classify cofounder seeking/hunting", () => {
  test("seeking and hunting forms affirm like looking-for", () => {
    expect(classify("seeking a technical cofounder").cofounderAffirmed).toBe(true);
    expect(classify("hunting for a technical cofounder").cofounderAffirmed).toBe(true);
    expect(classify("looking for a technical cofounder").cofounderAffirmed).toBe(true);
    expect(classify("seeking a technical cofounder?").cofounderAffirmed).toBe(false);
  });
});
