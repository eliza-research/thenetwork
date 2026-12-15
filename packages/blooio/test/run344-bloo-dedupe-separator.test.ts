import { describe, expect, test } from "vitest";
import { dedupeKeysFor } from "../src/blooio/webhook.ts";

describe("bloo-dedupe-separator", () => {
  test("bloo-dedupe-separator", () => {
    const a = dedupeKeysFor({ kind: "message", channel: "blooio:x", messageId: "y" } as never);
    const b = dedupeKeysFor({ kind: "message", channel: "blooio", messageId: "x:y" } as never);
    expect(a).not.toEqual(b);
    expect(dedupeKeysFor({ kind: "message", channel: "blooio", messageId: "m1" } as never)).toEqual(["msg:blooio:m1"]);
  });
});
