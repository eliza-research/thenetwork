import { describe, expect, test } from "vitest";
import { classifyBaseModelLicense } from "../src/model-flywheel.ts";

describe("classifyBaseModelLicense spelling", () => {
  test("the long and separator spellings of Apache 2.0 and MIT classify the same", () => {
    expect(classifyBaseModelLicense("Apache License 2.0")).toBe("LicenseApache2");
    expect(classifyBaseModelLicense("apache_2.0")).toBe("LicenseApache2");
    expect(classifyBaseModelLicense("Apache-2.0")).toBe("LicenseApache2");
    expect(classifyBaseModelLicense("MIT-license")).toBe("LicenseMit");
    expect(classifyBaseModelLicense("mit_license")).toBe("LicenseMit");
  });

  test("a restricted or lookalike licence stays restricted", () => {
    expect(classifyBaseModelLicense("GPL-3.0")).toBe("LicenseRestricted");
    expect(classifyBaseModelLicense("Apache License 2.0 with Commons Clause")).toBe("LicenseRestricted");
    expect(classifyBaseModelLicense("MIT-0")).toBe("LicenseRestricted");
  });
});
