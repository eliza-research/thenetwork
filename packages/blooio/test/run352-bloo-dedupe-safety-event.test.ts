import { describe, expect, test } from "vitest";
import { dedupeKeysFor } from "../src/blooio/webhook.ts";

describe("bloo-dedupe-safety-event", () => {
  test("bloo-dedupe-safety-event", () => {
    const ev = { kind: "safety", channel: "blooio", type: "safety.number_banned", action: "banned", line: "+12125550101", at: 1760000000000 } as never;
    expect(dedupeKeysFor(ev).length).toBe(1);
    expect(dedupeKeysFor(ev)).toEqual(dedupeKeysFor(ev));
  });
});
