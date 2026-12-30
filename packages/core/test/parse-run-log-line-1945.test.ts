import { expect, test } from "vitest";
import { parseRunLog } from "../src/runlog.ts";

test("valid logs parse as before, BOM and blank lines included", () => {
  const text = "\uFEFF{\"t\":1,\"type\":\"run_start\"}\n\n{\"t\":2,\"type\":\"run_end\"}\n";
  expect(parseRunLog(text).map(r => r.type)).toEqual(["run_start", "run_end"]);
});

test("a malformed line throws with its line number", () => {
  const text = "{\"t\":1,\"type\":\"run_start\"}\n\nnot json\n";
  expect(() => parseRunLog(text)).toThrow("run log line 3");
});

test("a JSON scalar or array line is not a run record", () => {
  expect(() => parseRunLog("42\n")).toThrow("run log line 1: not a run record");
  expect(() => parseRunLog("[1,2]\n")).toThrow("run log line 1: not a run record");
  expect(() => parseRunLog("{\"t\":1}\n")).toThrow("run log line 1: not a run record");
});
