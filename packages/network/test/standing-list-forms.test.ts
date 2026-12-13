import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand list forms", () => {
  test("reads show-me and singular forms like the canonical list command", () => {
    expect(standingIntentCommand("show me my intents")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("list my intent")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("show me my intents page 2")).toEqual({ kind: "ListIntents", page: 2 });
    expect(standingIntentCommand("list my intents")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("show me my banana")).toBeUndefined();
  });
});
