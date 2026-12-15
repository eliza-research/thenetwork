import { describe, expect, test } from "vitest";
import { digestJitter } from "../src/attention.ts";
import { DEFAULT_ATTENTION } from "../src/config.ts";

describe("eng-digest-jitter-fractional-spread", () => {
  test("eng-digest-jitter-fractional-spread", () => {
    const cfg = { ...DEFAULT_ATTENTION, digest: { ...DEFAULT_ATTENTION.digest, spreadMinutes: 2.5 } };
    const jitter = digestJitter("member-1" as never, cfg as never);
    expect(jitter % 60000).toBe(0);
    expect(jitter).toBeLessThan(2 * 60000);
  });
});
