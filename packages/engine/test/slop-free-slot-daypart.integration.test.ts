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

test("an every-day base keeps its days in free slots, minus any stated exception", () => {
  expect(freeSlots(["I am free every day"])).toEqual(["mon_eve", "tue_eve", "wed_eve", "thu_eve", "fri_eve", "sat_day", "sat_eve", "sun_day", "sun_eve"]);
  expect(freeSlots(["I am free every day except friday"])).toEqual(["mon_eve", "tue_eve", "wed_eve", "thu_eve", "sat_day", "sat_eve", "sun_day", "sun_eve"]);
  expect(freeSlots(["I am free every day except saturday"])).toEqual(["mon_eve", "tue_eve", "wed_eve", "thu_eve", "fri_eve", "sun_day", "sun_eve"]);
  expect(freeSlots(["I am free daily"])).toEqual(["mon_eve", "tue_eve", "wed_eve", "thu_eve", "fri_eve", "sat_day", "sat_eve", "sun_day", "sun_eve"]);
  expect(freeSlots(["I am free every evening"])).toEqual(["mon_eve", "tue_eve", "wed_eve", "thu_eve", "fri_eve", "sat_eve", "sun_eve"]);
  expect(freeSlots(["I am free every evening except friday"])).toEqual(["mon_eve", "tue_eve", "wed_eve", "thu_eve", "sat_eve", "sun_eve"]);
  expect(freeSlots(["I am not available on fridays"])).toEqual([]);
});
