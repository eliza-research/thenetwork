import { describe, expect, test } from "vitest";
import { classifyBaseModelLicense } from "../src/model-flywheel.ts";

describe("corp-license-apache-license-2", () => {
  test("corp-license-apache-license-2", () => {
    expect(classifyBaseModelLicense("Apache License 2.0")).toBe("LicenseApache2"); expect(classifyBaseModelLicense("Apache License, Version 2.0")).toBe("LicenseApache2");
    expect(classifyBaseModelLicense("MIT")).toBe("LicenseMit"); expect(classifyBaseModelLicense("GPL-3.0")).toBe("LicenseRestricted");
  });
});
