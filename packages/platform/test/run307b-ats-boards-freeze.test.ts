import { describe, expect, test } from "vitest";
import { CURATED_STARTUP_ATS_BOARDS } from "../src/external-recs/career.ts";

describe("curated ATS boards", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(CURATED_STARTUP_ATS_BOARDS)).toBe(true);
  });
});
