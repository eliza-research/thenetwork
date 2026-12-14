import { describe, expect, test } from "vitest";
import { peonSearchCommand } from "../service/peon-candidate-search.ts";

describe("peon candidate search blank list entries", () => {
  test("a trailing comma in a list does not void the whole draft", () => {
    const cmd = peonSearchCommand("PEON JOB SEARCH data analyst; level 2; minimum $85k; mode remote,; skills sql=3,");
    expect(cmd?.kind).toBe("draft");
    expect(cmd?.kind === "draft" ? cmd.terms?.modes : undefined).toEqual(["remote"]);
    expect(cmd?.kind === "draft" ? cmd.terms?.skills : undefined).toEqual([{ id: "sql", level: 3 }]);
  });
  test("a trailing separator in exclude does not void the draft", () => {
    const cmd = peonSearchCommand("PEON JOB SEARCH data analyst; level 2; minimum $85k; mode remote; exclude OtherCo|");
    expect(cmd?.kind === "draft" ? cmd.terms?.exclude.length : undefined).toBe(1);
  });
  test("a plain draft still parses", () => {
    const cmd = peonSearchCommand("PEON JOB SEARCH data analyst; level 2; minimum $85k; mode remote; skills sql=3");
    expect(cmd?.kind === "draft" ? cmd.terms?.modes : undefined).toEqual(["remote"]);
  });
});
