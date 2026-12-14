import { describe, expect, test } from "vitest";
import { LeakGuard } from "../src/guard.ts";

const url = "https://friends.help/join/abc123";
const check = (text: string) => new LeakGuard().check(text, { contacts: true, contactAllow: [url] });

describe("LeakGuard contactAllow with sentence punctuation", () => {
  test.each([
    `Join here: ${url}`,
    `Join here: ${url}.`,
    `Join here: ${url}, then reply`,
    `Join here (${url})`,
    `Join here: "${url}"`,
    `Join here: <${url}>!`,
    `Join here: ${url}?`,
  ])("allows the approved link wrapped in punctuation: %s", text => {
    expect(check(text)).toEqual([]);
  });

  test.each([
    `Join here: ${url}.evil.com`,
    `Join here: ${url}/extra`,
    `Join here: x${url}`,
    `Join here: ${url}2`,
  ])("still blocks a different link that merely contains the approved one: %s", text => {
    expect(check(text)).toContain("contact:url");
  });

  test("still blocks an unapproved link next to an approved one", () => {
    expect(check(`Join here: ${url}. Or https://evil.example/x`)).toContain("contact:url");
  });
});
