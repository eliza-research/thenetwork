import { describe, expect, test } from "vitest";
import { DoneStep } from "../src/components/DoneStep.tsx";

describe("ui-donestep-blank-firstname", () => {
  test("ui-donestep-blank-firstname", () => {
    expect(JSON.stringify(DoneStep({ firstName: "  " }))).toContain("You’re in."); expect(JSON.stringify(DoneStep({ firstName: "  " }))).not.toContain("in, .");
    expect(JSON.stringify(DoneStep({ firstName: " Maya " }))).toContain("You’re in, Maya.");
  });
});
