import { describe, expect, test } from "vitest";
import { meetingSpot, neighborhood } from "../src/geo.ts";
import { zipForArea } from "../service/packs.ts";

describe("NYC area spellings with a hyphen, a dot or lower case", () => {
  test("hyphen/space and dot spellings resolve to the canonical neighborhood", () => {
    expect(neighborhood("Bed Stuy").name).toBe("Bed-Stuy");
    expect(neighborhood("St George").name).toBe("St. George");
    expect(neighborhood("St.George").name).toBe("St. George");
    expect(neighborhood("Williamsburg.").name).toBe("Williamsburg");
    expect(neighborhood("nowhere real").name).toBe("Midtown");
  });

  test("meetingSpot counts a Bed Stuy participant instead of dropping them", () => {
    const spot = meetingSpot(["Bed Stuy", "Astoria"], "social");
    expect(Object.keys(spot?.minutes ?? {}).sort()).toEqual(["Astoria", "Bed-Stuy"]);
  });

  test("a lowercase or spaced NYC home area gets the same zip as the canonical name", () => {
    expect(zipForArea("williamsburg")).toBeDefined();
    expect(zipForArea("williamsburg")).toBe(zipForArea("Williamsburg"));
    expect(zipForArea("Bed Stuy")).toBe(zipForArea("Bed-Stuy"));
    expect(zipForArea("nowhere real")).toBeUndefined();
  });
});
