import { describe, expect, test } from "vitest";
import { parseScaleArgs } from "./scale.ts";

describe("scale argument parsing", () => {
  test("documented ladder and worker forms parse unchanged", () => {
    expect(parseScaleArgs([])).toEqual({ kind: "ladder", packs: [], worlds: [], sizes: [], lanes: [] });
    expect(parseScaleArgs(["--packs", "friends,slop", "--worlds", "zipf,dense", "--sizes", "1000,2000", "--lanes", "Friend"]))
      .toEqual({ kind: "ladder", packs: ["friends", "slop"], worlds: ["zipf", "dense"], sizes: [1000, 2000], lanes: ["Friend"] });
    expect(parseScaleArgs(["--packs=friends", "--sizes=300000"]))
      .toEqual({ kind: "ladder", packs: ["friends"], worlds: [], sizes: [300000], lanes: [] });
    expect(parseScaleArgs(["--rung-json", "out.json", "--app", "friends", "--world", "planted", "--lane", "Friend", "--n", "1000", "--slice-index", "1", "--slice-count", "4"]))
      .toEqual({ kind: "rung", rungJson: "out.json", app: "friends", world: "planted", lane: "Friend", n: 1000, sliceIndex: 1, sliceCount: 4 });
  });

  test("unknown, duplicate, and value-less options are refused before any rung runs", () => {
    expect(() => parseScaleArgs(["--pack", "friends"])).toThrow(/unknown argument --pack/);
    expect(() => parseScaleArgs(["extra"])).toThrow(/unknown argument extra/);
    expect(() => parseScaleArgs(["--packs"])).toThrow(/--packs requires a value/);
    expect(() => parseScaleArgs(["--packs="])).toThrow(/--packs requires a value/);
    expect(() => parseScaleArgs(["--packs", "friends", "--packs", "slop"])).toThrow(/duplicate option --packs/);
    expect(() => parseScaleArgs(["--sizes", "1000", "--sizes", "2000"])).toThrow(/duplicate option --sizes/);
    expect(() => parseScaleArgs(["--rung-json"])).toThrow(/--rung-json requires a value/);
    expect(() => parseScaleArgs(["--rung-json", "out.json", "--app", "friends", "--app", "slop", "--world", "planted", "--lane", "Friend", "--n", "1000"]))
      .toThrow(/duplicate option --app/);
  });

  test("empty or duplicate list entries and bad worker values are refused", () => {
    expect(() => parseScaleArgs(["--packs", "friends,"])).toThrow(/--packs has an empty entry/);
    expect(() => parseScaleArgs(["--packs", "friends,friends"])).toThrow(/--packs has a duplicate entry/);
    expect(() => parseScaleArgs(["--sizes", "1000.5"])).toThrow(/--sizes must be an integer/);
    expect(() => parseScaleArgs(["--rung-json", "out.json", "--app", "friends"])).toThrow(/--world is required/);
    expect(() => parseScaleArgs(["--rung-json", "out.json", "--app", "friend", "--world", "planted", "--lane", "Friend", "--n", "1000"]))
      .toThrow(/unknown --app friend/);
    expect(() => parseScaleArgs(["--rung-json", "out.json", "--app", "friends", "--world", "planted", "--lane", "Friend", "--n", "1000", "--slice-index", "4", "--slice-count", "4"]))
      .toThrow(/--slice-index must be smaller/);
  });
});
