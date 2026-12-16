import { describe, expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemberStep, memberLanesHrefOf } from "../src/components/MemberStep.tsx";

describe("ui-memberstep-padded-lanes-href", () => {
  test("ui-memberstep-padded-lanes-href", () => {
    expect(memberLanesHrefOf("  /lanes  ")).toBe("/lanes"); expect(renderToStaticMarkup(createElement(MemberStep, { lanesHref: "  /lanes  " }))).toContain("href=\"/lanes\"");
    expect(memberLanesHrefOf("   ")).toBe("/lanes"); expect(memberLanesHrefOf("/lanes")).toBe("/lanes");
  });
});
