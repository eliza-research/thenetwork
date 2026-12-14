import { expect, test } from "vitest";
import { extractSlopProfile } from "../src/packs/dating/extract.ts";

const freeSlots = (messages: string[]) => extractSlopProfile(messages).free.map(f => f.value);
const weeknights = ["mon_eve", "tue_eve", "wed_eve", "thu_eve", "fri_eve"];

test("a stated day part stays with its day group in free slots", () => {
  expect(freeSlots(["I am free weekday mornings"])).toEqual([]);
  expect(freeSlots(["I am free weekday afternoons"])).toEqual([]);
  expect(freeSlots(["I am free weekday evenings"])).toEqual(weeknights);
  expect(freeSlots(["I am free weekdays"])).toEqual(weeknights);
  expect(freeSlots(["I am free weekday mornings and evenings"])).toEqual(weeknights);
  expect(freeSlots(["I am free weekend mornings and evenings"])).toEqual(["sat_day", "sat_eve", "sun_day", "sun_eve"]);
  expect(freeSlots(["I am free weekend evenings and mornings"])).toEqual(["sat_day", "sat_eve", "sun_day", "sun_eve"]);
  expect(freeSlots(["I am free on weekends, mornings and evenings."])).toEqual(["sat_day", "sat_eve", "sun_day", "sun_eve"]);
  expect(freeSlots(["I am free on weekends, evenings and mornings."])).toEqual(["sat_day", "sat_eve", "sun_day", "sun_eve"]);
  expect(freeSlots(["I am free weekend mornings"])).toEqual(["sat_day", "sun_day"]);
  expect(freeSlots(["I am free weekend evenings"])).toEqual(["sat_eve", "sun_eve"]);
  expect(freeSlots(["I am free weekday evenings", "I am busy weekday mornings"])).toEqual(weeknights);
  expect(freeSlots(["I am free Saturday morning and Sunday evening"])).toEqual(["sat_day", "sun_eve"]);
  expect(freeSlots(["I am free Saturday evening and Sunday morning"])).toEqual(["sat_eve", "sun_day"]);
  expect(freeSlots(["I am free mornings on Saturday and evenings on Sunday"])).toEqual(["sat_day", "sun_eve"]);
  expect(freeSlots(["I am free Monday evening and Saturday morning"])).toEqual(["mon_eve", "sat_day"]);
  expect(freeSlots(["I am free Saturday and Sunday mornings"])).toEqual(["sat_day", "sun_day"]);
  expect(freeSlots(["I am free Saturday morning and evening"])).toEqual(["sat_day", "sat_eve"]);
  expect(freeSlots(["I am free Tuesday morning"])).toEqual([]);
  expect(freeSlots(["I am free Tuesday morning and evening"])).toEqual(["tue_eve"]);
  expect(freeSlots(["I am free weekdays, mornings"])).toEqual([]);
  expect(freeSlots(["I am free weekday mornings, and evenings"])).toEqual(weeknights);
  expect(freeSlots(["I am free weekend mornings, and evenings"])).toEqual(["sat_day", "sat_eve", "sun_day", "sun_eve"]);
});

test("early, late, and mid- modifiers keep their day part in free slots", () => {
  expect(freeSlots(["I am free weekend early mornings"])).toEqual(["sat_day", "sun_day"]);
  expect(freeSlots(["I am free weekend late evenings"])).toEqual(["sat_eve", "sun_eve"]);
  expect(freeSlots(["I am free weekend mid-afternoons"])).toEqual(["sat_day", "sun_day"]);
  expect(freeSlots(["I am free weekend late nights"])).toEqual(["sat_eve", "sun_eve"]);
  expect(freeSlots(["I am free weekday early mornings"])).toEqual([]);
  expect(freeSlots(["I am free weekday late afternoons"])).toEqual([]);
  expect(freeSlots(["I am free weekday late evenings"])).toEqual(weeknights);
  expect(freeSlots(["I am free weekend mornings and late evenings"])).toEqual(["sat_day", "sat_eve", "sun_day", "sun_eve"]);
  expect(freeSlots(["I am free early mornings on weekends"])).toEqual(["sat_day", "sun_day"]);
  expect(freeSlots(["I am free Saturday early morning"])).toEqual(["sat_day"]);
  expect(freeSlots(["I am free Saturday late evening"])).toEqual(["sat_eve"]);
});

test("breakfast, coffee, and dinner read as their day part in free slots", () => {
  expect(freeSlots(["I am free Saturday breakfast"])).toEqual(["sat_day"]);
  expect(freeSlots(["I am free weekend breakfast"])).toEqual(["sat_day", "sun_day"]);
  expect(freeSlots(["I am free weekday breakfast"])).toEqual([]);
  expect(freeSlots(["I am free breakfast on weekends"])).toEqual(["sat_day", "sun_day"]);
  expect(freeSlots(["I am free Saturday coffee"])).toEqual(["sat_day"]);
  expect(freeSlots(["I am free Saturday dinner"])).toEqual(["sat_eve"]);
  expect(freeSlots(["I am free weekend dinners"])).toEqual(["sat_eve", "sun_eve"]);
  expect(freeSlots(["I am free dinner on Saturday"])).toEqual(["sat_eve"]);
  expect(freeSlots(["I am free Saturday morning and dinner"])).toEqual(["sat_day", "sat_eve"]);
  expect(freeSlots(["I am free weekday dinner"])).toEqual(weeknights);
  expect(freeSlots(["I am free Saturday breakfast and evening"])).toEqual(["sat_day", "sat_eve"]);
});
