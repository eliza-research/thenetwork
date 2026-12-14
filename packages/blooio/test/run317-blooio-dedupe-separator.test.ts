import { describe, expect, test } from "vitest";
import { dedupeKeysFor } from "../src/blooio/webhook.ts";

describe("blooio-dedupe-separator", () => {
  test("blooio-dedupe-separator", () => {
    const a = dedupeKeysFor({ kind: "reaction", channel: "blooio", chatId: "a:b", from: "c", reaction: "like", at: 1 } as never);
    const b = dedupeKeysFor({ kind: "reaction", channel: "blooio", chatId: "a", from: "b:c", reaction: "like", at: 1 } as never);
    expect(a).not.toEqual(b);
  });
});
