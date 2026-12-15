import { describe, expect, test } from "vitest";
import { parseRunLog } from "../src/runlog.ts";

describe("core-runlog-nonrecord-lines", () => {
  test("core-runlog-nonrecord-lines", () => {
    { expect(parseRunLog("123\n\"x\"\nnull\n[]\n{\"type\":\"run_end\"}\n{\"t\":1,\"type\":\"run_end\"}")).toHaveLength(1); }
    { expect(parseRunLog("{\"t\":1,\"type\":\"run_start\"}\n{\"t\":2,\"type\":\"run_end\"}")).toHaveLength(2); }
    { expect(parseRunLog("{\"t\":1,\"type\":\"run_start\"}\n{\"t\":2,\"type\":\"run_en")).toHaveLength(1); }
  });
});
