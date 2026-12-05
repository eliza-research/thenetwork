import { describe, expect, test } from "vitest";
import { composeText } from "../src/compose.ts";
import { assertSendableUrl } from "../src/links.ts";

describe("notify assertSendableUrl hardening", () => {
  test("accepts standard HTTPS allowed URLs (including explicit :443) and case-insensitive extraHosts", () => {
    expect(assertSendableUrl("https://ntwrk.party/t/AbCdEfGhIjKl")).toBe("https://ntwrk.party/t/AbCdEfGhIjKl");
    expect(assertSendableUrl("https://ntwrk.party:443/t/AbCdEfGhIjKl")).toBe("https://ntwrk.party:443/t/AbCdEfGhIjKl");
    expect(assertSendableUrl("https://App.Example.com/t/AbCdEfGhIjKl", ["App.Example.com"])).toBe(
      "https://App.Example.com/t/AbCdEfGhIjKl",
    );
  });

  test("rejects userinfo credentials and non-default ports", () => {
    expect(() => assertSendableUrl("https://evil.com@ntwrk.party/t/AbCdEfGhIjKl")).toThrow(/userinfo/i);
    expect(() => assertSendableUrl("https://user:pass@ntwrk.party/t/AbCdEfGhIjKl")).toThrow(/userinfo/i);
    expect(() => assertSendableUrl("https://ntwrk.party:8443/t/AbCdEfGhIjKl")).toThrow(/port/i);
  });

  test("rejects whitespace and control characters the URL parser would strip or encode", () => {
    expect(() => assertSendableUrl("https://ntwrk.party/t/AbCdEfGhIjKl\nhttps://evil.example/")).toThrow(/whitespace/i);
    expect(() => assertSendableUrl("https://ntwrk.party/t/AbCd EfGhIjKl")).toThrow(/whitespace/i);
    expect(() => assertSendableUrl("https://ntwrk.party/t/AbCdEfGhIjKl\t")).toThrow(/whitespace/i); expect(() => assertSendableUrl("https://ntwrk.party/t/Ab\u0001CdEfGhIjKl")).toThrow(/whitespace/i);
  });

  test("composeText refuses button-page base URLs carrying userinfo or non-default ports", () => {
    const item = {
      id: "inb_1",
      personId: "per_1",
      app: "friends" as const,
      eventType: "plan",
      subjectId: "sub_1",
      dedupeKey: "k1",
      urgency: "requested" as const,
      summary: "Dinner at 7 is confirmed.",
      createdAt: 1_760_000_000_000,
    };
    const delivery = { mode: "button_page" as const, assistants: ["claude"] as ["claude"], reason: "test" };
    expect(() => composeText([item], delivery, "T-234567", "https://evil.com@ntwrk.party")).toThrow(/userinfo/i);
    expect(() => composeText([item], delivery, "T-234567", "https://ntwrk.party:8443")).toThrow(/port/i);
  });
});
