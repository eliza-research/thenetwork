import { describe, expect, test } from "vitest";
import { distancePhrase } from "../src/packs/dating/copy.ts";

describe("distancePhrase bounded bands", () => {
  test("less-than and within bands render cleanly", () => {
    expect(distancePhrase("less than 2 mi")).toBe("less than 2 mi away");
    expect(distancePhrase("within 2 mi")).toBe("within 2 mi away");
    expect(distancePhrase("under 2 mi")).toBe("under 2 mi away");
    expect(distancePhrase("2-5 mi")).toBe("about 2-5 mi away");
  });
});
