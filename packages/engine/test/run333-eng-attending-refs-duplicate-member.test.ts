import { describe, expect, test } from "vitest";
import { attendingRefs } from "../src/judgeCommon.ts";

describe("eng-attending-refs-duplicate-member", () => {
  test("eng-attending-refs-duplicate-member", () => {
    expect(attendingRefs({ P1: "m1", P2: "m1", P3: "m2" } as never, { participants: ["m1", "m2"] } as never)).toEqual(["P1", "P3"]);
    expect(attendingRefs({ P1: "m9" } as never, { participants: ["m1"] } as never)).toEqual([]);
  });
});
