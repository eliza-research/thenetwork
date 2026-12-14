import { describe, expect, test } from "vitest";
import { parseEmulateDevCliArgs } from "./emulate-dev.ts";
import { EMULATE_DEFAULT_TICK_MS, EMULATE_DEFAULT_TIME_SCALE } from "./lib/emulate-stack.ts";

describe("parseEmulateDevCliArgs counts", () => {
  test("a count that is not a plain decimal integer falls back instead of being read in part", () => {
    const cli = parseEmulateDevCliArgs(["--seed", "2x", "--tick-ms", "250.9", "--time-scale", "0x10"], {});
    expect(cli.seed).toBe(1);
    expect(cli.tickMs).toBe(EMULATE_DEFAULT_TICK_MS);
    expect(cli.timeScale).toBe(EMULATE_DEFAULT_TIME_SCALE);
  });

  test("plain decimal counts still read as written", () => {
    const cli = parseEmulateDevCliArgs(["--seed", "7", "--tick-ms", "250", "--time-scale", "4"], {});
    expect(cli.seed).toBe(7);
    expect(cli.tickMs).toBe(250);
    expect(cli.timeScale).toBe(4);
  });
});
