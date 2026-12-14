import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

describe("LeakGuard messaging and payment app handles", () => {
  test.each([
    "my viber is samlee_nyc",
    "my skype is samlee_nyc",
    "my kakaotalk is samlee_nyc",
    "my threema is samlee_nyc",
    "my facetime is samlee_nyc",
    "my weixin is samlee_nyc",
    "my zelle is samlee_nyc",
    "my paypal is samlee_nyc",
    "my revolut is samlee_nyc",
    "find me on viber samlee",
    "find me on skype samlee",
    "viber: samlee_nyc",
    "paypal: samlee_nyc",
    "add samlee_nyc on zelle",
  ])("blocks a named handle: %s", text => {
    expect(findLeaks(text)).toContain("contact:handle");
  });

  test.each([
    "my viber is broken",
    "my skype is down",
    "my paypal is great",
    "we can facetime tomorrow",
    "the revolut card arrived",
  ])("keeps an ordinary mention clean: %s", text => {
    expect(findLeaks(text)).toEqual([]);
  });
});
