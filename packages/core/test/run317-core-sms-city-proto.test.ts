import { describe, expect, test } from "vitest";
import { cityTzLabel } from "../src/smsCopy.ts";

describe("core-sms-city-proto", () => {
  test("core-sms-city-proto", () => {
    expect(cityTzLabel("toString")).toBe("local time");
    expect(cityTzLabel("constructor")).toBe("local time");
    expect(cityTzLabel("san francisco")).toBe("Pacific time");
  });
});
