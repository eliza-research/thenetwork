import { describe, expect, test } from "vitest";
import { classifyBaseModelLicense } from "../src/model-flywheel.ts";

describe("corp-license-apache-version-spelling", () => {
  test("corp-license-apache-version-spelling", () => {
    expect(classifyBaseModelLicense("Apache License, Version 2.0")).toBe("LicenseApache2");
    expect(classifyBaseModelLicense("Apache License Version 2.0")).toBe("LicenseApache2");
    expect(classifyBaseModelLicense("GPL-3.0")).toBe("LicenseRestricted");
  });
});
