import { describe, expect, test } from "vitest";
import { detectKeyword } from "../src/consent.ts";

describe("repeated START and HELP keywords", () => {
  test("a repeated start keyword resumes like the single keyword", () => {
    expect(detectKeyword("START START")).toBe("start");
    expect(detectKeyword("START START START")).toBe("start");
    expect(detectKeyword("UNSTOP UNSTOP")).toBe("start");
    expect(detectKeyword("RESUME RESUME")).toBe("start");
  });

  test("a repeated help keyword answers like the single keyword", () => {
    expect(detectKeyword("HELP HELP")).toBe("help");
    expect(detectKeyword("INFO INFO")).toBe("help");
  });

  test("single and mixed keywords keep their current meaning", () => {
    expect(detectKeyword("START")).toBe("start");
    expect(detectKeyword("HELP")).toBe("help");
    expect(detectKeyword("STOP STOP")).toBe("stop");
    expect(detectKeyword("START HELP")).toBeUndefined();
    expect(detectKeyword("HELP START")).toBeUndefined();
    expect(detectKeyword("START STOP")).toBeUndefined();
  });
});
