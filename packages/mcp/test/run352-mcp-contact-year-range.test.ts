import { describe, expect, test } from "vitest";
import { contactOrCode } from "../src/tools.ts";

describe("mcp-contact-year-range", () => {
  test("mcp-contact-year-range", () => {
    expect(contactOrCode("I worked in kitchens 2019-2024 and love hiking")).toBe(false);
    expect(contactOrCode("my code is 2019-2024")).toBe(true);
    expect(contactOrCode("call me on 415 555 0132")).toBe(true);
    expect(contactOrCode("I worked in kitchens 2019 - 2024 and love hiking")).toBe(false);
    expect(contactOrCode("I worked in kitchens 2019\u20132024 and love hiking")).toBe(false);
    expect(contactOrCode("my code is 2019 - 2024")).toBe(true);
  });
});
