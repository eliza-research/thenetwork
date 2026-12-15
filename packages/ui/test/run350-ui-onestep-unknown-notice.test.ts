import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-onestep-unknown-notice", () => {
  test("ui-onestep-unknown-notice", () => {
    { const source = readFileSync(new URL("../src/components/OneStepPage.tsx", import.meta.url), "utf8"); expect(source).toContain("notices[notice as Exclude<StepNotice, \"NoStepNotice\">] ? <Alert"); }
    { expect(source).toContain("OneStepPage"); }
  });
});
