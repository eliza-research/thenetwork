import { describe, expect, test } from "vitest";
import { classifyBaseModelLicense } from "../src/model-flywheel.ts";

describe("corp-license-apache-2-spelling", () => {
  test("corp-license-apache-2-spelling", () => {
    expect(classifyBaseModelLicense("Apache-2")).toBe("LicenseApache2");
    expect(classifyBaseModelLicense("apache2.0")).toBe("LicenseApache2");
    expect(classifyBaseModelLicense("Apache-2.0")).toBe("LicenseApache2");
    expect(classifyBaseModelLicense("GPL-3.0")).toBe("LicenseRestricted");
  });
});
