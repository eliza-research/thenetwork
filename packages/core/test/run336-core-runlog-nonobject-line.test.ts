import { describe, expect, test } from "vitest";
import { parseRunLog } from "../src/runlog.ts";

describe("core-runlog-nonobject-line", () => {
  test("core-runlog-nonobject-line", () => {
    expect(() => parseRunLog("{\"t\":1,\"type\":\"run_end\"}\n42")).toThrow(/line 2/); expect(() => parseRunLog("[1,2]")).toThrow(/line 1/); expect(() => parseRunLog("null")).toThrow(/not a record/);
    expect(parseRunLog("{\"t\":1,\"type\":\"run_end\"}")).toHaveLength(1); expect(parseRunLog("")).toEqual([]);
  });
});
