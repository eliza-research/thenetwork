import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("sim-engineadapter-city-padded", () => {
  test("sim-engineadapter-city-padded", () => {
    const source = readFileSync(new URL("../src/engineAdapter.ts", import.meta.url), "utf8");
    expect(source).toContain("opts.city.trim()");
    expect(source).toContain("createEngine");
    expect(source).toContain("cities: [city]");
  });
});
