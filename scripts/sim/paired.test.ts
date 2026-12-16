import { describe, expect, test } from "vitest";
import { parseArgs, seedList } from "./paired.ts";

const FLAGS = ["block", "a", "b", "seeds", "a-salt", "b-salt", "a-opts", "b-opts", "json"];

describe("paired argument parsing", () => {
  test("reads --flag value and --flag=value", () => {
    const values = parseArgs(["--block", "friends", "--seeds=1-5", "--b-salt=1", "--a-opts", '{"x":"a=b"}'], FLAGS);
    expect(values.get("block")).toBe("friends");
    expect(values.get("seeds")).toBe("1-5");
    expect(values.get("b-salt")).toBe("1");
    expect(values.get("a-opts")).toBe('{"x":"a=b"}');
  });

  test("refuses an unknown, repeated, valueless or positional argument", () => {
    expect(() => parseArgs(["--b-salt2", "1"], FLAGS)).toThrow("unknown argument --b-salt2");
    expect(() => parseArgs(["friends"], FLAGS)).toThrow("unknown argument friends");
    expect(() => parseArgs(["--seeds", "1-5", "--seeds", "1-99"], FLAGS)).toThrow("--seeds was given more than once");
    expect(() => parseArgs(["--json"], FLAGS)).toThrow("--json needs a value");
    expect(() => parseArgs(["--json="], FLAGS)).toThrow("--json needs a value");
    expect(() => parseArgs(["--json", "--seeds", "1-5"], FLAGS)).toThrow("--json needs a value");
  });

  test("a seed named twice runs once, in first-named order", () => {
    expect(seedList("3,1-3,2")).toEqual([3, 1, 2]);
    expect(seedList("1-3")).toEqual([1, 2, 3]);
  });
});
