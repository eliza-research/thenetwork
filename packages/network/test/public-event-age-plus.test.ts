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
