import { describe, expect, test } from "vitest";
import { parseEmulateDevCliArgs } from "./emulate-dev.ts";

describe("parseEmulateDevCliArgs integer options", () => {
  test("a value with trailing junk falls back instead of truncating", () => {
    const cli = parseEmulateDevCliArgs(["--seed", "7abc", "--tick-ms", "100abc", "--time-scale", "2x"], {});
    expect(cli.seed).toBe(1);
    expect(cli.tickMs).toBe(2000);
    expect(cli.timeScale).toBe(60);
    expect(parseEmulateDevCliArgs(["--seed", "0x10"], {}).seed).toBe(1);
    expect(parseEmulateDevCliArgs(["--tick-ms", "1e3"], {}).tickMs).toBe(2000);
    expect(parseEmulateDevCliArgs(["--time-scale", "2.5"], {}).timeScale).toBe(60);
  });

  test("plain decimal values and floors keep working", () => {
    const cli = parseEmulateDevCliArgs(["--seed", "7", "--tick-ms", "100", "--time-scale", "2"], {});
    expect(cli.seed).toBe(7);
    expect(cli.tickMs).toBe(100);
    expect(cli.timeScale).toBe(2);
    expect(parseEmulateDevCliArgs(["--tick-ms", "10"], {}).tickMs).toBe(50);
    expect(parseEmulateDevCliArgs([], { MOCK_SERVICES_SEED: "9junk" }).seed).toBe(1);
  });
});
