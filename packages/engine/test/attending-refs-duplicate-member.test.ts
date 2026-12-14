import { describe, expect, test } from "vitest";
import { attendingRefs } from "../src/judgeCommon.ts";

describe("attendingRefs duplicated member", () => {
  test("a member under two refs is one attending ref, the first", () => {
    expect(attendingRefs({ P1: "a", P2: "a", P3: "b" } as never, { participants: ["a", "b"] } as never)).toEqual(["P1", "P3"]);
    expect(attendingRefs({ P1: "a", P2: "a" } as never, { participants: ["a"] } as never)).toEqual(["P1"]);
  });

  test("distinct members and non-participants keep their reading", () => {
    expect(attendingRefs({ P1: "a", P2: "b", P3: "c" } as never, { participants: ["a", "c"] } as never)).toEqual(["P1", "P3"]);
    expect(attendingRefs({ P1: "a" } as never, { participants: [] } as never)).toEqual([]);
  });
});
