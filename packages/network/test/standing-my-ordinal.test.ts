import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand possessive ordinal positions", () => {
  test("reads 'my <ordinal> intent' like 'the <ordinal> intent'", () => {
    expect(standingIntentCommand("pause my second intent")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("close my first one")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("resume my 3rd intent")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 3 } });
    expect(standingIntentCommand("keep my second")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 2 } });
  });

  test("a wrong ordinal suffix or a non-position tail stays unread", () => {
    expect(standingIntentCommand("pause my 2th intent")).toBeUndefined();
    expect(standingIntentCommand("pause my second song")).toBeUndefined();
  });
});
