import { describe, expect, test } from "vitest";
import { classifyBaseModelLicense, classifySpanDataDomain, sampleLaplace } from "../src/model-flywheel.ts";
describe("model flywheel classification", () => {
  test("private span apps, license spellings and Laplace scale", () => {
    expect(classifySpanDataDomain({ app: " Friends " } as never)).toBe("FriendsPrivateDm");
    expect(classifySpanDataDomain({ app: "SLOP" } as never)).toBe("SlopPrivateDm");
    expect(classifyBaseModelLicense("Apache License 2.0")).toBe("LicenseApache2");
    expect(Number.isFinite(sampleLaplace({ next: () => 0.75 } as never, Number.NaN))).toBe(true);
  });
});
