import { describe, expect, test } from "vitest";
import { parseRunLog } from "../src/runlog.ts";

describe("core-runlog-line-errors", () => {
  test("core-runlog-line-errors", () => {
    expect(parseRunLog("{\"t\":0,\"type\":\"run_start\"}\n")).toHaveLength(1);
    expect(() => parseRunLog("{\"t\":0,\"type\":\"run_start\"}\n{bad")).toThrow(/line 2/);
    expect(() => parseRunLog("null")).toThrow(/line 1: not a run record/);
    expect(() => parseRunLog("[1,2]")).toThrow(/not a run record/);
  });
});
