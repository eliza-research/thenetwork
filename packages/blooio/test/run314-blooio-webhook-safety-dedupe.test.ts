import { describe, expect, test } from "vitest";
import { dedupeKeysFor } from "../src/blooio/webhook.ts";

describe("blooio-webhook-safety-dedupe", () => {
  test("blooio-webhook-safety-dedupe", () => {
    const ev = { kind: "safety", channel: "blooio", type: "safety.number_banned", action: "ban", line: "+12125550101", at: 42 } as never;
    expect(dedupeKeysFor(ev)).toEqual(["sf:safety.number_banned:+12125550101:ban:42"]);
    expect(dedupeKeysFor({ kind: "ignored", type: "x", reason: "y" } as never)).toEqual([]);
  });
});
