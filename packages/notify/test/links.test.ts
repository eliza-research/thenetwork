import { describe, expect, test } from "vitest";
import { composeText, composeThreadText } from "../src/compose.ts";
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
    expect(() => assertSendableUrl("https://ntwrk.party/t/Ab Cd")).toThrow(/whitespace/i);
    expect(() => assertSendableUrl("https://ntwrk.party/t/Ab\nCd")).toThrow(/whitespace/i);
    expect(() => assertSendableUrl("https://ntwrk.party/t/Ab\tCd")).toThrow(/whitespace/i);
    expect(assertSendableUrl("https://ntwrk.party/t/Ab%20Cd")).toBe("https://ntwrk.party/t/Ab%20Cd");
  });

  test("rejects raw non-ASCII URLs that fit the character cap but not one SMS segment", () => {
    // 22 + 130 = 152 chars, under MAX_URL_CHARS, but each raw accented
    // letter forces UCS-2 encoding (70 chars per segment) and would
    // percent-encode to six ASCII chars as a URI.
    const accented = `https://ntwrk.party/t/${"ê".repeat(130)}`;
    expect(accented.length).toBeLessThanOrEqual(160);
    expect(() => assertSendableUrl(accented)).toThrow(/non-ASCII/i);
    expect(() => assertSendableUrl("https://ntwrk.party/t/cafê")).toThrow(/non-ASCII/i);
    // The percent-encoded spelling of the same path stays sendable.
    expect(assertSendableUrl("https://ntwrk.party/t/caf%C3%AA")).toBe("https://ntwrk.party/t/caf%C3%AA");
  });

  test("composeText refuses button-page base URLs carrying userinfo or non-default ports", () => {
    const item = {
      id: "inb_1",
      personId: "per_1",
      app: "friendship" as const,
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

describe("notify composeThreadText", () => {
  test("keeps each summary on one line so it cannot inject extra thread lines", () => {
    const item = (summary: string) => ({
      id: "inb_1", personId: "per_1", app: "friendship", eventType: "plan", subjectId: "sub_1",
      dedupeKey: "k1", urgency: "requested" as const, summary, createdAt: 1_760_000_000_000,
    });
    const text = composeThreadText([item("Plan confirmed\n+99 more.\r\nhttps://evil.example"), item("Second")]);
    expect(text.split("\n")).toEqual(["Plan confirmed +99 more. https://evil.example", "Second"]);
  });
});
