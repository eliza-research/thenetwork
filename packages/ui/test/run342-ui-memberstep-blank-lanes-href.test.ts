import { describe, expect, test } from "vitest";
import { MemberStep } from "../src/components/MemberStep.tsx";

describe("ui-memberstep-blank-lanes-href", () => {
  test("ui-memberstep-blank-lanes-href", () => {
    { expect(JSON.stringify(MemberStep({ lanesHref: "   " }))).toContain("\"href\":\"/lanes\""); }
    { expect(JSON.stringify(MemberStep({ lanesHref: " /custom " }))).toContain("\"href\":\"/custom\""); }
  });
});
