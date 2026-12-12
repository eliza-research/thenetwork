import { expect, test } from "vitest";
import { availabilityTags } from "../src/classify.ts";

test("a stated day part stays with its own day group in availability tags", () => {
  expect(availabilityTags("free mornings on weekdays and evenings on weekends")).toEqual([
    "evening:Sun", "morning:Mon", "morning:Tue", "morning:Wed", "morning:Thu", "morning:Fri", "evening:Sat",
  ]);
  expect(availabilityTags("free evenings on weekdays, mornings on weekends")).toEqual([
    "morning:Sun", "evening:Mon", "evening:Tue", "evening:Wed", "evening:Thu", "evening:Fri", "morning:Sat",
  ]);
  expect(availabilityTags("free mornings on Saturday and evenings on Sunday")).toEqual(["evening:Sun", "morning:Sat"]);
  expect(availabilityTags("free evenings on Tuesday and mornings on Saturday")).toEqual(["evening:Tue", "morning:Sat"]);
  expect(availabilityTags("evenings on Tue and Thu")).toEqual(["evening:Tue", "evening:Thu"]);
  expect(availabilityTags("mornings and evenings on weekends")).toEqual(["morning:Sun", "evening:Sun", "morning:Sat", "evening:Sat"]);
});
