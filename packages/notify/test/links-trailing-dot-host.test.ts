import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("assertSendableUrl trailing-dot host", () => {
  test("a root-dot spelling of an allowed host is the same host", () => {
    expect(assertSendableUrl("https://ntwrk.party./t/T-234567")).toBe("https://ntwrk.party./t/T-234567");
    expect(assertSendableUrl("https://app.example.com./t/T-234567", ["App.Example.com."])).toBe(
      "https://app.example.com./t/T-234567",
    );
  });

  test("a root-dot spelling does not hide a shortener or a lookalike", () => {
    expect(() => assertSendableUrl("https://bit.ly./x", ["bit.ly"])).toThrow(/shortener/i);
    expect(() => assertSendableUrl("https://ntwrk.party.evil.example./t/T-234567")).toThrow(/host not allowed/i);
  });
});
