import { describe, expect, test } from "vitest";
import { detectKeyword } from "../src/consent.ts";

describe("detectKeyword START/HELP courtesy", () => {
  test("reads a please or repeat around START and HELP", () => {
    expect(detectKeyword("START PLEASE")).toBe("start");
    expect(detectKeyword("please start")).toBe("start");
    expect(detectKeyword("HELP PLEASE")).toBe("help");
    expect(detectKeyword("START START")).toBe("start");
    expect(detectKeyword("START")).toBe("start");
    expect(detectKeyword("HELP")).toBe("help");
    expect(detectKeyword("start the car")).toBeUndefined();
  });
});
