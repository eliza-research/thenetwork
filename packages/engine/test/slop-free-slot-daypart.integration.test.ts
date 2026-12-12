import { describe, expect, test } from "vitest";
import { extractSlopProfile } from "../src/packs/slop/extract.ts";

const freeOf = (text: string) => extractSlopProfile([text]).free.map(f => f.value);
const WEEKNIGHTS = ["mon_eve", "tue_eve", "wed_eve", "thu_eve", "fri_eve"];

describe("free-slot day parts (#2546)", () => {
  test("weekday mornings and afternoons store no free slot", () => {
    expect(freeOf("I am free weekday mornings")).toEqual([]);
    expect(freeOf("I am free weekday afternoons")).toEqual([]);
  });

  test("weekend mornings and evenings store both weekend slots in either order", () => {
    expect(freeOf("I am free weekend mornings and evenings")).toEqual(["sat_day", "sat_eve", "sun_day", "sun_eve"]);
    expect(freeOf("I am free weekend evenings and mornings")).toEqual(["sat_day", "sat_eve", "sun_day", "sun_eve"]);
  });

  test("busy weekday mornings do not remove stated weekday evenings", () => {
    const ob = extractSlopProfile(["I am free weekday evenings"]);
    expect(ob.free.map(f => f.value)).toEqual(WEEKNIGHTS);
    const after = extractSlopProfile(["I am busy weekday mornings"], ob);
    expect(after.free.map(f => f.value)).toEqual(WEEKNIGHTS);
  });

  test("existing day-group readings keep their slots", () => {
    expect(freeOf("I am free weekday evenings")).toEqual(WEEKNIGHTS);
    expect(freeOf("I am free weekdays")).toEqual(WEEKNIGHTS);
    expect(freeOf("I am free weekend mornings")).toEqual(["sat_day", "sun_day"]);
    expect(freeOf("I am free weekend evenings")).toEqual(["sat_eve", "sun_eve"]);
  });
});
