import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand ordinal positions", () => {
  test("reads an ordinal word position like its digit", () => {
    expect(standingIntentCommand("pause the second one")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("close the first")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("resume the third intent")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 3 } });
    expect(standingIntentCommand("pause 2")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
  });

  test("reads a numeric ordinal position and page", () => {
    expect(standingIntentCommand("close 2nd")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("keep the 3rd")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 3 } });
    expect(standingIntentCommand("list intents page second")).toEqual({ kind: "ListIntents", page: 2 });
    expect(standingIntentCommand("list my intents 2nd")).toEqual({ kind: "ListIntents", page: 2 });
  });

  test("a wrong ordinal suffix or a non-position tail stays unread", () => {
    expect(standingIntentCommand("pause 2th")).toBeUndefined();
    expect(standingIntentCommand("pause the music")).toBeUndefined();
    expect(standingIntentCommand("pause the second song")).toBeUndefined();
  });
});
