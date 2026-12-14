import { describe, expect, test } from "vitest";
import { ReplyFields } from "../src/judgeCommon.ts";

describe("engine-reply-score-fractional", () => {
  test("engine-reply-score-fractional", () => {
    const f = new ReplyFields({}, "not an object"); expect(f.score(3.5, "score")).toBeUndefined(); expect(f.errs).toContain("score");
    const g = new ReplyFields({}, "not an object"); expect(g.score("4", "score")).toBe(4);
  });
});
