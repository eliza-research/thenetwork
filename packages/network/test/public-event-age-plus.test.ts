import { expect, test } from "vitest";
import { listedEventMinimumAge } from "../../core/src/public-event-age.ts";

test("listedEventMinimumAge does not read an 18/21-plus count as a minimum age", () => {
  for (const title of [
    "Night Market — 18 plus food trucks",
    "Summer Fest — 21 plus cocktails",
    "Camp Fair — 18 plus activities",
    "Raffle Night — 21 plus tickets",
    "Rooftop Night — 21 plus beers",
    "Gala — 18 plus prizes",
    "Food Fest — 18 plus food stalls",
    "21 plus food",
    "18 plus games",
  ]) {
    expect(listedEventMinimumAge({ title, tags: [] }), title).toBe(0);
  }
  expect(listedEventMinimumAge({ title: "Rooftop Night — 21 plus entry, ID required", tags: [] })).toBe(21);
});

test("listedEventMinimumAge reads a stated plus age other than 18/21 as the minimum", () => {
  for (const [title, min] of [
    ["Singles Mixer — 25 plus", 25],
    ["Teen Night — 16 plus", 16],
    ["Rooftop Jazz — 30 plus", 30],
    ["Gallery Night — 21 plus", 21],
    ["Open Mic (18 plus)", 18],
  ] as const) {
    expect(listedEventMinimumAge({ title, tags: [] }), title).toBe(min);
  }
  for (const title of [
    "Night Market — 25 plus food trucks",
    "Summer Fest — 30 plus cocktails",
    "Street Fair with 50 plus vendors",
    "Rooftop Night — 25 plus attendees",
    "Gala — 30 plus members",
    "Festival, 25 plus performers",
    "Conference — 30 plus speakers",
    "Expo — 40 plus exhibitors",
    "Retreat — 25 plus workshops",
    "Summit — 30 plus sessions",
  ]) {
    expect(listedEventMinimumAge({ title, tags: [] }), title).toBe(0);
  }
});
