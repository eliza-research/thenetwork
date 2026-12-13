import { describe, expect, test } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("styleViolations bare handle", () => {
  test("an @handle without a dot is contact details", () => {
    expect(styleViolations("find me @mayarose")).toContain("contact_details");
    expect(styleViolations("find me @maya.rose")).toContain("contact_details");
    expect(styleViolations("meet @ 7pm at the cafe")).not.toContain("contact_details");
    expect(styleViolations("see you Saturday")).not.toContain("contact_details");
  });
});
