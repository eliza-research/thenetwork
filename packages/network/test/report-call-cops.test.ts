import { describe, expect, test } from "vitest";
import { statesImmediateDanger } from "../src/reports.ts";
describe("statesImmediateDanger call phrasing", () => {
  test("call the cops is immediate danger", () => {
    expect(statesImmediateDanger("call the cops")).toBe(true);
    expect(statesImmediateDanger("call the police")).toBe(true);
    expect(statesImmediateDanger("call the venue")).toBe(false);
  });
});
