import { describe, expect, test } from "vitest";
import { lanesHrefOrDefault } from "../src/components/DoneStep.tsx";

describe("ui-donestep-blank-lanes-href", () => {
  test("ui-donestep-blank-lanes-href", () => {
    expect(lanesHrefOrDefault("")).toBe("/lanes");
    expect(lanesHrefOrDefault("   ")).toBe("/lanes");
    expect(lanesHrefOrDefault(" /my-lanes ")).toBe("/my-lanes");
    expect(lanesHrefOrDefault("/my-lanes")).toBe("/my-lanes");
  });
});
