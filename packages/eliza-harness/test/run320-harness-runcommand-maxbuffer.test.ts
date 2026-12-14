import { describe, expect, test } from "vitest";
import { pinProblems } from "../src/checkout.ts";

describe("harness-runcommand-maxbuffer", () => {
  test("harness-runcommand-maxbuffer", async () => {
    // setup: prepared checkout with >1MB of git status --porcelain output
    expect(() => pinProblems({ offline: true })).not.toThrow(/ENOBUFS|maxBuffer/);
  });
});
