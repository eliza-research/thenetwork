import { describe, expect, test } from "vitest";
import { cityTzLabel } from "../src/smsCopy.ts";

describe("core-sms-city-underscore-label", () => {
  test("core-sms-city-underscore-label", () => {
    expect(cityTzLabel("san_francisco")).toBe("Pacific time"); expect(cityTzLabel("los-angeles")).toBe("Pacific time");
    expect(cityTzLabel("San Francisco")).toBe("Pacific time"); expect(cityTzLabel("atlantis")).toBe("local time"); expect(cityTzLabel("san_francisco_")).toBe("Pacific time"); expect(cityTzLabel("_sf")).toBe("Pacific time");
  });
});
