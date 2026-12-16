import { describe, expect, test } from "vitest";
import { parseSitesDevArgs } from "./sites-dev.ts";

describe("sites-dev argument parsing", () => {
  test("no arguments and a lone separator select all four sites", () => {
    expect(parseSitesDevArgs([]).map((s) => s.app)).toEqual(["ntwrk", "slop", "peon", "friends"]);
    expect(parseSitesDevArgs(["--"]).map((s) => s.app)).toEqual(["ntwrk", "slop", "peon", "friends"]);
  });

  test("site names and domains select only those sites, after an optional separator", () => {
    expect(parseSitesDevArgs(["--", "slop", "peon"]).map((s) => s.app)).toEqual(["slop", "peon"]);
    expect(parseSitesDevArgs(["slop.date", "friends.help"]).map((s) => s.app)).toEqual(["slop", "friends"]);
  });

  test("a site named twice, by name or domain, is refused before anything starts", () => {
    expect(() => parseSitesDevArgs(["slop", "slop"])).toThrow(/duplicate site slop/);
    expect(() => parseSitesDevArgs(["slop", "slop.date"])).toThrow(/duplicate site slop\.date/);
    expect(() => parseSitesDevArgs(["peon.biz", "peon"])).toThrow(/duplicate site peon/);
  });

  test("unknown flags and unknown sites are refused with a named error", () => {
    expect(() => parseSitesDevArgs(["--verbose"])).toThrow(/unknown argument --verbose/);
    expect(() => parseSitesDevArgs(["--", "--", "slop"])).toThrow(/unknown argument --/);
    expect(() => parseSitesDevArgs(["slpo"])).toThrow(/unknown site: slpo/);
  });
});
