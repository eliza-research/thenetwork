import { describe, expect, test } from "vitest";
import { parseRunLog } from "../src/runlog.ts";
describe("parseRunLog malformed lines", () => {
  test("well-formed records survive malformed and non-record lines", () => {
    const text = [
      '{"t":1,"type":"network_error","error":"x"}',
      "{truncated",
      "42",
      '["not","a","record"]',
      '{"t":2,"type":"network_error","error":"y"}',
      "",
    ].join("\n");
    const records = parseRunLog(text);
    expect(records).toHaveLength(2);
    expect(records.map(r => r.t)).toEqual([1, 2]);
  });
});
