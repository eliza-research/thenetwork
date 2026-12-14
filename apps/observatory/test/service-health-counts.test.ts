import { describe, expect, test } from "vitest";
import { parseServiceHealth } from "../src/sources/service.ts";

const health = (patch: Record<string, unknown> = {}) => ({
  channel: "imessage",
  matchingAllowed: true,
  lastTick: { stored: 1_700_000_000_000, savedAt: 1_700_000_000_000 },
  lockHolder: null,
  backlog: { outboundWaiting: 2 },
  refusals: { channel: { refused: 1 } },
  ...patch,
});

describe("parseServiceHealth counts", () => {
  test("negative counts and tick times are an unknown shape", () => {
    expect(parseServiceHealth(health({ backlog: { outboundWaiting: -1 } }))).toBeUndefined();
    expect(parseServiceHealth(health({ refusals: { channel: { refused: -2 } } }))).toBeUndefined();
    expect(parseServiceHealth(health({ lastTick: { stored: -1, savedAt: null } }))).toBeUndefined();
  });

  test("zero and positive counts still parse", () => {
    expect(parseServiceHealth(health({ backlog: { outboundWaiting: 0 }, refusals: { channel: {} } }))?.backlog.outboundWaiting).toBe(0);
    expect(parseServiceHealth(health())?.refusals.channel).toEqual({ refused: 1 });
    expect(parseServiceHealth(health({ lastTick: { stored: null, savedAt: null } }))?.lastTick.stored).toBeNull();
  });
});
