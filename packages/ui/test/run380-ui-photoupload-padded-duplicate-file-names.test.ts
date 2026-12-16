import { describe, expect, test } from "vitest";
import { chosenFileNamesOf, consentTextOf } from "../src/components/PhotoUploadPageView.tsx";

describe("ui-photoupload-padded-duplicate-file-names", () => {
  test("ui-photoupload-padded-duplicate-file-names", () => {
    expect(chosenFileNamesOf(["  beach.jpg  ", "beach.jpg", "   ", "park.png"])).toEqual(["beach.jpg", "park.png"]); expect(consentTextOf("  I agree  ")).toBe("I agree");
    expect(chosenFileNamesOf([])).toEqual([]); expect(chosenFileNamesOf(["beach.jpg"])).toEqual(["beach.jpg"]); expect(consentTextOf("   ")).toBe("");
  });
});
