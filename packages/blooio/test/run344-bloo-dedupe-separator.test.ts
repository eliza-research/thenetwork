import { describe, expect, test } from "vitest";
import { dedupeKeysFor } from "../src/blooio/webhook.ts";

describe("bloo-dedupe-separator", () => {
  test("bloo-dedupe-separator", () => {
    const a = dedupeKeysFor({ kind: "message", channel: "blooio:x", messageId: "y" } as never);
    const b = dedupeKeysFor({ kind: "message", channel: "blooio", messageId: "x:y" } as never);
    expect(a).not.toEqual(b);
    expect(dedupeKeysFor({ kind: "message", channel: "blooio", messageId: "m1" } as never)).toEqual(["msg:blooio:m1"]);
    expect(dedupeKeysFor({ kind: "message", channel: "blooio", messageId: "\uD800" } as never)).toEqual(["msg:blooio:\uD800"]);
    const rx = (chatId: string, from: string) => dedupeKeysFor({ kind: "reaction", chatId, from, targetMessageId: "t1", reaction: "like", at: 1 } as never);
    expect(rx("a:b", "c")).not.toEqual(rx("a", "b:c"));
  });
});
