import { describe, expect, test } from "vitest";
import { classifyBaseModelLicense } from "../src/model-flywheel.ts";

describe("corp-flywheel-license-full-names", () => {
  test("corp-flywheel-license-full-names", () => {
    expect(classifyBaseModelLicense("Apache License, Version 2.0")).toBe("LicenseApache2"); expect(classifyBaseModelLicense("MIT License (MIT)")).toBe("LicenseMit");
    expect(classifyBaseModelLicense("GPL-3.0")).toBe("LicenseRestricted"); expect(classifyBaseModelLicense("Apache-2.0")).toBe("LicenseApache2");
  });
});
