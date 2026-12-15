import { describe, expect, test } from "vitest";
import { classifyBaseModelLicense } from "../src/model-flywheel.ts";

describe("corp-license-mit-parenthetical", () => {
  test("corp-license-mit-parenthetical", () => {
    expect(classifyBaseModelLicense("The MIT License (MIT)")).toBe("LicenseMit");
    expect(classifyBaseModelLicense("MIT")).toBe("LicenseMit");
    expect(classifyBaseModelLicense("GPL-3.0")).toBe("LicenseRestricted");
  });
});
