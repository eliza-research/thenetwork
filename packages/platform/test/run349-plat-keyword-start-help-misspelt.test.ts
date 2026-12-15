import { describe, expect, test } from "vitest";
import { detectKeyword } from "../src/consent.ts";

describe("plat-keyword-start-help-misspelt", () => {
  test("plat-keyword-start-help-misspelt", () => {
    expect(detectKeyword("STARTT")).toBe("start");
    expect(detectKeyword("HELPP")).toBe("help");
    expect(detectKeyword("START")).toBe("start");
    expect(detectKeyword("hello")).toBeUndefined();
  });
});
