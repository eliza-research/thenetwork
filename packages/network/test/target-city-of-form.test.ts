import { describe, expect, test } from "vitest";
import { extractTargetCity } from "../src/classify.ts";

describe("extractTargetCity of-form cities", () => {
  test("reads an of-form city whole instead of truncating to its first word", () => {
    expect(extractTargetCity("I just moved to Isle of Palms")).toBe("Isle of Palms");
    expect(extractTargetCity("I moved to King of Prussia")).toBe("King of Prussia");
    expect(extractTargetCity("I moved to City of Industry")).toBe("City of Industry");
    expect(extractTargetCity("Are there events in King of Prussia?")).toBe("King of Prussia");
  });

  test("a plain city still reads as itself, and an of-tail after it is not swallowed", () => {
    expect(extractTargetCity("I moved to Austin")).toBe("Austin");
    expect(extractTargetCity("I moved to Austin of Texas")).toBe("Austin");
    expect(extractTargetCity("I moved to San Luis")).toBe("San Luis");
  });
});
