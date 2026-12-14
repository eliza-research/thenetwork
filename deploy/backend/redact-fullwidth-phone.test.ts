import { describe, expect, test } from "vitest";
import { redact } from "./backend.ts";

describe("redact fullwidth phone", () => {
  test("a fullwidth phone number is masked like an ascii one", () => {
    expect(redact("call ４１５-５５５-０１３２ now")).toBe("call [phone] now");
    expect(redact("call ＋１４１５５５５０１３２ now")).toBe("call [phone] now");
    expect(redact("call （４１５） ５５５-０１３２ now")).not.toContain("５５５");
  });
  test("plain text and ascii masking are unchanged", () => {
    expect(redact("call +14155550132 now")).toBe("call [phone] now");
    expect(redact("no number here")).toBe("no number here");
  });
});
