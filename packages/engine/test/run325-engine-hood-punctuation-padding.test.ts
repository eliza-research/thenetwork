import { describe, expect, test } from "vitest";
import { hood } from "../src/packs/friendship/geo.ts";

describe("engine-hood-punctuation-padding", () => {
  test("engine-hood-punctuation-padding", () => {
    expect(hood(" Astoria ")?.name).toBe("Astoria"); expect(hood("St George")?.name).toBe("St. George"); expect(hood("upper-west-side")?.name).toBe("Upper West Side"); expect(hood("Hells Kitchen")?.name).toBe("Hell's Kitchen");
    expect(hood("astoria")?.name).toBe("Astoria"); expect(hood("nowhereville")).toBeUndefined();
  });
});
