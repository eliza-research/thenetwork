import { describe, expect, test } from "vitest";
import { zipForArea } from "../src/packs/dating/zips.ts";

describe("eng-zip-for-area-market-case", () => {
  test("eng-zip-for-area-market-case", () => {
    expect(zipForArea("Astoria", "NYC" as never)?.zip).toBe(zipForArea("Astoria", "nyc")?.zip);
    expect(zipForArea("Astoria", "nyc")).toBeDefined();
  });
});
