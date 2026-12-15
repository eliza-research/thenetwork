import { describe, expect, test } from "vitest";
import { normalizeContactValue } from "../src/pacing/compliance.ts";

describe("core-normalize-contact-kind-case", () => {
  test("core-normalize-contact-kind-case", () => {
    { expect(normalizeContactValue(" Email " as never, " A@Example.COM ")).toBe("a@example.com"); expect(normalizeContactValue("sms" as never, "someone")).toBeNull(); }
    { expect(normalizeContactValue("handle", "@Someone")).toBe("someone"); expect(normalizeContactValue("email", "a@example.com")).toBe("a@example.com"); }
  });
});
