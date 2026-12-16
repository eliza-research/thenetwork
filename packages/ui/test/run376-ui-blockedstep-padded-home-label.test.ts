import { describe, expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BlockedStep, homeLabelOf } from "../src/components/BlockedStep.tsx";

describe("ui-blockedstep-padded-home-label", () => {
  test("ui-blockedstep-padded-home-label", () => {
    expect(homeLabelOf("  Back to peon.biz  ")).toBe("Back to peon.biz"); expect(renderToStaticMarkup(createElement(BlockedStep, { reason: "InviteOnly", homeLabel: "  Back to peon.biz  " }))).toContain(">Back to peon.biz</a>");
    expect(homeLabelOf("   ")).toBe("Back home"); expect(homeLabelOf("Back home")).toBe("Back home");
  });
});
