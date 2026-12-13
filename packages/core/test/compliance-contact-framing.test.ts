import { describe, expect, it } from "vitest";
import { normalizeContactValue } from "../src/pacing/compliance.ts";
describe("normalizeContactValue framing", () => {
  it("keeps platform-shifted handles apart and refuses dotted emails", () => {
    expect(normalizeContactValue("handle", "c", "a:b")).not.toBe(normalizeContactValue("handle", "b:c", "a"));
    expect(normalizeContactValue("email", "a@b..com")).toBeNull();
    expect(normalizeContactValue("email", "a..b@c.com")).toBeNull();
    expect(normalizeContactValue("email", "a@b.com")).toBe("a@b.com");
  });
});
