import { describe, expect, it } from "vitest";
import { cleanPhrase } from "../src/smsCopy.ts";

describe("cleanPhrase format characters", () => {
  it("a zero-width-only phrase cleans to empty and bidi controls are stripped", () => {
    expect(cleanPhrase(" \u200b ")).toBe("");
    expect(cleanPhrase("Blue\u200b Bottle")).toBe("Blue Bottle");
    expect(cleanPhrase("\u202eBlue Bottle\u202c")).toBe("Blue Bottle");
    expect(cleanPhrase("\ufeffchess")).toBe("chess");
  });
  it("controls: normal phrases clean exactly as before", () => {
    expect(cleanPhrase("  trail_running?  ")).toBe("trail running");
    expect(cleanPhrase("Blue Bottle")).toBe("Blue Bottle");
  });
});
