import { expect, test } from "vitest";
import { extractSlopProfile } from "../src/packs/dating/extract.ts";

const freeSlots = (messages: string[]) => extractSlopProfile(messages).free.map(f => f.value);

test("a refused free time is not recorded as availability", () => {
  expect(freeSlots(["never free on Fridays"])).toEqual([]);
  expect(freeSlots(["never available on weekends"])).toEqual([]);
  expect(freeSlots(["Fridays don't work for me"])).toEqual([]);
  expect(freeSlots(["weekends don't work for me"])).toEqual([]);
  expect(freeSlots(["I can't do Fridays"])).toEqual([]);
  expect(freeSlots(["unavailable on Saturdays"])).toEqual([]);
  expect(freeSlots(["free weekends, never Fridays"])).toEqual(["sat_day", "sat_eve", "sun_day", "sun_eve"]);
  expect(freeSlots(["never free Fridays but free Saturdays"])).toEqual(["sat_day", "sat_eve"]);
  expect(freeSlots(["free Fridays, Saturdays don't work for me"])).toEqual(["fri_eve"]);
});

test("a refused free time removes a slot recorded in an earlier turn", () => {
  expect(freeSlots(["free Fridays and Saturdays", "not available Fridays"])).toEqual(["sat_day", "sat_eve"]);
  expect(freeSlots(["free Fridays and Saturdays", "never free on Fridays"])).toEqual(["sat_day", "sat_eve"]);
  expect(freeSlots(["free Fridays and Saturdays", "Fridays don't work for me"])).toEqual(["sat_day", "sat_eve"]);
  expect(freeSlots(["free Fridays and Saturdays", "I can't do Fridays anymore"])).toEqual(["sat_day", "sat_eve"]);
});

test("positive availability still reads as before", () => {
  expect(freeSlots(["usually free Fridays"])).toEqual(["fri_eve"]);
  expect(freeSlots(["free Fridays and Saturdays"])).toEqual(["fri_eve", "sat_day", "sat_eve"]);
  expect(freeSlots(["free any night except Fridays"])).toEqual(["mon_eve", "tue_eve", "wed_eve", "thu_eve", "sat_eve", "sun_eve"]);
  expect(freeSlots(["not free on Fridays, free Saturdays"])).toEqual(["sat_day", "sat_eve"]);
  expect(freeSlots(["can't do Fridays but Saturdays are free"])).toEqual(["sat_day", "sat_eve"]);
});
