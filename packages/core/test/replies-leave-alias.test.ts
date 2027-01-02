import { describe, expect, test } from "vitest";
import { parseOptOut } from "../src/replies.ts";

const APPS = ["slop.date", "peon.biz", "friends.help", "ntwrk.party"];

describe("parseOptOut recognises explicit lane-alias leave requests as app-scoped", () => {
  test("dating and work/business leave requests with straight or smart apostrophes are app-scoped", () => {
    for (const text of [
      "leave dating",
      "leave work",
      "I'd like to leave dating",
      "I\u2019d like to leave dating",
      "I\u2019d like to unsubscribe from dating",
      "I\u2019d like to quit work",
      "Id like to leave business",
    ]) {
      expect(parseOptOut(text, { apps: APPS }), text).toEqual({
        match: "likely",
        scope: "app",
        lang: "en",
      });
    }
  });

  test("ambiguous or non-explicit phrases do not match as app-scoped lane aliases", () => {
    expect(parseOptOut("quit the dating app", { apps: APPS }).scope).not.toBe("app");
    expect(parseOptOut("stop dating", { apps: APPS }).scope).toBe("all");
    expect(parseOptOut("stop work", { apps: APPS }).scope).toBe("all");
  });
});
