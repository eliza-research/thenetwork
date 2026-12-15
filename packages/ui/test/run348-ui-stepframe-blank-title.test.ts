import { describe, expect, test } from "vitest";
import { StepFrame } from "../src/components/StepFrame.tsx";

describe("ui-stepframe-blank-title", () => {
  test("ui-stepframe-blank-title", () => {
    { expect(JSON.stringify(StepFrame({ title: "   " }))).toContain("\"Step\""); }
    { expect(JSON.stringify(StepFrame({ title: "Enter the code" }))).toContain("Enter the code"); }
  });
});
