import { describe, expect, test } from "vitest";
import { compareCounts } from "./lib.ts";

describe("compareCounts inherited member names", () => {
  test("a table named constructor that the manifest lacks reads as absent, not a function", () => {
    expect(compareCounts({}, { constructor: 5 })).toEqual([{ table: "constructor", want: null, got: 5 }]);
    expect(compareCounts({ toString: 5 }, {})).toEqual([{ table: "toString", want: 5, got: null }]);
  });
  test("matching counts still compare equal, including inherited names", () => {
    expect(compareCounts({ constructor: 5, "public.members": 3 }, { constructor: 5, "public.members": 3 })).toEqual([]);
    expect(compareCounts({ "public.members": 3 }, { "public.members": 4 })).toEqual([
      { table: "public.members", want: 3, got: 4 },
    ]);
  });
});
