import { describe, expect, test } from "vitest";
import { parseServiceHealth } from "../src/sources/service.ts";

const valid = {
  channel: "sms", matchingAllowed: true,
  lastTick: { stored: 1_700_000_000_000, savedAt: 1_700_000_060_000 },
  lockHolder: null, backlog: { outboundWaiting: 3 }, refusals: { channel: { failed: 2 } },
};

describe("service health counts and tick times", () => {
  test("a well-formed health answer still parses", () => {
    expect(parseServiceHealth(valid)?.backlog.outboundWaiting).toBe(3);
  });
  test("a negative backlog, refusal count or tick time is not a health answer", () => {
    expect(parseServiceHealth({ ...valid, backlog: { outboundWaiting: -1 } })).toBeUndefined();
    expect(parseServiceHealth({ ...valid, refusals: { channel: { failed: -2 } } })).toBeUndefined();
    expect(parseServiceHealth({ ...valid, lastTick: { stored: -1, savedAt: null } })).toBeUndefined();
    expect(parseServiceHealth({ ...valid, lastTick: { stored: null, savedAt: -1 } })).toBeUndefined();
  });
});
