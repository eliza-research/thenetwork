import { describe, expect, test } from "vitest";
import { uniqueDrawingPaths } from "../src/components/AgentLogo.tsx";

describe("ui-agentlogo-duplicate-paths", () => {
  test("ui-agentlogo-duplicate-paths", () => {
    expect(uniqueDrawingPaths(["M1", "M2", "M1"])).toEqual(["M1", "M2"]);
    expect(uniqueDrawingPaths(["M1", "M2"])).toEqual(["M1", "M2"]);
    expect(uniqueDrawingPaths([])).toEqual([]);
  });
});
