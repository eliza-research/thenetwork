import { describe, expect, test } from "vitest";
import { normalizeAddress } from "../src/phone.ts";

describe("bloo-normalize-chat-blank", () => {
  test("bloo-normalize-chat-blank", () => {
    expect(normalizeAddress("chat: ")).toBe(""); expect(normalizeAddress("CHAT:")).toBe("");
    expect(normalizeAddress("chat:AbC")).toBe("chat:AbC");
  });
});
