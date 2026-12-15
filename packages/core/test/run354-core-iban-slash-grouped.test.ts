import { describe, expect, test } from "vitest";
import { maskPii } from "../src/pii.ts";

describe("core-iban-slash-grouped", () => {
  test("core-iban-slash-grouped", () => {
    { const out = maskPii("iban DE89/3704/0044/0532/0130/00 ok"); expect(out).not.toContain("3704"); expect(out).not.toContain("0130"); expect(out).not.toContain("DE89"); }
    { expect(maskPii("iban DE89 3704 0044 0532 0130 00 ok")).not.toContain("3704"); expect(maskPii("meet at 10/12 ok")).toContain("10/12"); }
  });
});
