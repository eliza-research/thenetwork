import { describe, expect, test } from "vitest";
import { standingEvidenceKey } from "../src/match/standing.ts";

describe("eng-standing-evidence-padded-source", () => {
  test("eng-standing-evidence-padded-source", () => {
    expect(standingEvidenceKey("ntwrk" as never, "m1" as never, "Friend" as never, "seeker" as never, " src-1 ")).toBe(standingEvidenceKey("ntwrk" as never, "m1" as never, "Friend" as never, "seeker" as never, "src-1"));
    expect(standingEvidenceKey("ntwrk" as never, "m1" as never, "Friend" as never, "seeker" as never, "src-2")).not.toBe(standingEvidenceKey("ntwrk" as never, "m1" as never, "Friend" as never, "seeker" as never, "src-1"));
  });
});
