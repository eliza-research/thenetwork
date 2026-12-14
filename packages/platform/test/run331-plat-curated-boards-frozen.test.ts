import { describe, expect, test } from "vitest";
import { CURATED_STARTUP_ATS_BOARDS } from "../src/external-recs/career.ts";

describe("plat-curated-boards-frozen", () => {
  test("plat-curated-boards-frozen", () => {
    expect(Object.isFrozen(CURATED_STARTUP_ATS_BOARDS)).toBe(true); expect(CURATED_STARTUP_ATS_BOARDS.every(board => Object.isFrozen(board))).toBe(true);
    expect(CURATED_STARTUP_ATS_BOARDS[0]?.slug).toBe("ramp");
  });
});
