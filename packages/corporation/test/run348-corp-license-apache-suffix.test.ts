import { describe, expect, test } from "vitest";
import { classifyBaseModelLicense } from "../src/model-flywheel.ts";

describe("corp-license-apache-suffix", () => {
  test("corp-license-apache-suffix", () => {
    expect(classifyBaseModelLicense("Apache-2.0 License")).toBe("LicenseApache2");
    expect(classifyBaseModelLicense("Apache License 2.0")).toBe("LicenseApache2");
    expect(classifyBaseModelLicense("GPL-3.0")).toBe("LicenseRestricted");
  });
  test("run349 follow-up", () => {
    expect(classifyBaseModelLicense("Apache 2.0 License")).toBe("LicenseApache2");
    expect(classifyBaseModelLicense("Apache-2.0 license.")).toBe("LicenseApache2");
    expect(classifyBaseModelLicense("MIT License")).toBe("LicenseMit");
  });
});
