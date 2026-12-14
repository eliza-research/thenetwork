import { describe, expect, test } from "vitest";
import { tzForCity } from "../src/outreach.ts";

describe("net-outreach-tz-blank-city", () => {
  test("net-outreach-tz-blank-city", () => {
    expect(tzForCity(" ")).toBe(tzForCity(undefined));
    expect(tzForCity(undefined)).toBe("America/New_York");
  });
});
