import { describe, expect, test } from "vitest";
import { toE164 } from "../src/phone.ts";

describe("blooio-phone-trunk-zero-country", () => {
  test("blooio-phone-trunk-zero-country", () => {
    expect(toE164("+49 (0)30 901820")).toBe("+4930901820");
    expect(toE164("0049 (0)30 901820")).toBe("+4930901820");
    expect(toE164("+44 (0)20 7946 0958")).toBe("+442079460958");
  });
});
