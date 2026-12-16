import { describe, expect, test } from "vitest";
import { parseArgs } from "./sim-full-app.ts";

describe("sim-full-app argument parsing", () => {
  test("keeps the documented defaults and valid forms", () => {
    expect(parseArgs([])).toEqual({ days: 21, seed: 1, json: false, help: false });
    expect(parseArgs(["--", "--days=30", "--seed", "-2", "--json"])).toEqual({ days: 30, seed: -2, json: true, help: false });
    expect(parseArgs(["-h"]).help).toBe(true);
  });
  test("refuses arguments it cannot honor instead of running the defaults", () => {
    expect(() => parseArgs(["--day", "30"])).toThrow("unknown argument --day");
    expect(() => parseArgs(["extra"])).toThrow("unknown argument extra");
    expect(() => parseArgs(["--json=true"])).toThrow("unknown argument --json=true");
    expect(() => parseArgs(["--days"])).toThrow("--days needs a value");
    expect(() => parseArgs(["--days="])).toThrow("--days needs a value");
    expect(() => parseArgs(["--seed", "--json"])).toThrow("--seed needs a value");
    expect(() => parseArgs(["--days", "abc"])).toThrow("--days must be an integer");
    expect(() => parseArgs(["--days", "7.9"])).toThrow("--days must be an integer");
    expect(() => parseArgs(["--days", "3"])).toThrow("--days must be at least 7");
    expect(() => parseArgs(["--seed", "2", "--seed", "3"])).toThrow("--seed was given more than once");
  });
});
