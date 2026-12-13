import { describe, expect, it } from "vitest";
import { normalizeAddress } from "../src/phone.ts";
describe("normalizeAddress chat targets", () => {
  it("an empty chat id keys as missing, a real one keeps its case", () => {
    expect(normalizeAddress("chat:")).toBe("");
    expect(normalizeAddress("CHAT:  ")).toBe("");
    expect(normalizeAddress("chat:AbC")).toBe("chat:AbC");
  });
});
