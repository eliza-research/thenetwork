import { describe, expect, test } from "vitest";
import { homeCityOf, isVoipLineType, parseAttribution, parseJoin } from "../src/accounts.ts";

describe("plat-join-birth-date-snake", () => {
  test("plat-join-birth-date-snake", () => {
    const join = parseJoin({ firstName: "Ana", birth_date: "1990-05-01", consent: { sms: true, version: "v1" } });
    expect(join?.birthDate).toBe(19900501);
  });
});
