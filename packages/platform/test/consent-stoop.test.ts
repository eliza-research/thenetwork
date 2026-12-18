import { describe, expect, test } from "vitest";
import { detectKeyword } from "../src/consent.ts";

describe("detectKeyword misspelt STOP", () => {
  test("stoop does not opt anyone out", () => {
    expect(detectKeyword("stoop")).toBeUndefined();
    expect(detectKeyword("STOOP")).toBeUndefined();
    expect(detectKeyword("Stoop!")).toBeUndefined();
  });

  test("elongated STOP spellings still opt out", () => {
    expect(detectKeyword("STOP")).toBe("stop");
    expect(detectKeyword("STOPP")).toBe("stop");
    expect(detectKeyword("STOOOP")).toBe("stop");
    expect(detectKeyword("SSTOOPP")).toBe("stop");
  });
});
