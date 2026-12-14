import { describe, expect, test } from "vitest";
import { estimateTravelMinutes } from "../src/cities.ts";

describe("geo-travel-unknown-city-same-area", () => {
  test("geo-travel-unknown-city-same-area", () => {
    expect(estimateTravelMinutes("nowhere" as never, "Mission", "mission")).toBe(5);
    expect(estimateTravelMinutes("nowhere" as never, "Mission", "Hayes")).toBe(30);
  });
});
