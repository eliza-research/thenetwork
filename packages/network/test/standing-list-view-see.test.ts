import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand view/see list", () => {
  test("reads view and see like list/show", () => {
    expect(standingIntentCommand("view my intents")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("see my intents page 2")).toEqual({ kind: "ListIntents", page: 2 });
    expect(standingIntentCommand("list my intents")).toEqual({ kind: "ListIntents", page: 1 });
    expect(standingIntentCommand("view my banana")).toBeUndefined();
  });
});
