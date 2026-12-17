import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify assertSendableUrl trailing-dot hosts", () => {
  test("a trailing dot names the same allowed host", () => {
    expect(assertSendableUrl("https://ntwrk.party./t/T-234567")).toBe("https://ntwrk.party./t/T-234567");
    expect(assertSendableUrl("https://app.example.com./t/T-234567", ["app.example.com"])).toBe(
      "https://app.example.com./t/T-234567",
    );
    expect(assertSendableUrl("https://app.example.com/t/T-234567", ["app.example.com."])).toBe(
      "https://app.example.com/t/T-234567",
    );
    expect(() => assertSendableUrl("https://ntwrk.party.evil.example/t/T-234567")).toThrow(/host not allowed/i);
    expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/shortener/i);
  });
});
