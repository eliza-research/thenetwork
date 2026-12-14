import { describe, expect, test } from "vitest";
import { hierarchyCreditPm } from "../src/tags/relations.ts";

describe("core-hierarchy-credit-unknown", () => {
  test("core-hierarchy-credit-unknown", () => {
    expect(hierarchyCreditPm("nope:unknown", "nope:unknown")).toBe(0);
    expect(hierarchyCreditPm("interest:climbing", "interest:climbing")).toBe(1000);
  });
});
