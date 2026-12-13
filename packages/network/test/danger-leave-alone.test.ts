import { describe, expect, test } from "vitest";
import { statesImmediateDanger } from "../src/reports.ts";
describe("statesImmediateDanger leave alone", () => {
  test("refusing to leave someone alone is immediate danger, online is not", () => {
    expect(statesImmediateDanger("he won't leave me alone")).toBe(true);
    expect(statesImmediateDanger("she refuses to leave us alone")).toBe(true);
    expect(statesImmediateDanger("he won't leave me alone on instagram")).toBe(false);
    expect(statesImmediateDanger("please leave me alone")).toBe(false);
  });
});
