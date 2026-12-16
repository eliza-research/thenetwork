import { describe, expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StepFrame, stepTitleOf } from "../src/components/StepFrame.tsx";

describe("ui-stepframe-padded-title", () => {
  test("ui-stepframe-padded-title", () => {
    expect(stepTitleOf("  You are in  ")).toBe("You are in"); expect(renderToStaticMarkup(createElement(StepFrame, { title: "  You are in  " }, "Body"))).toContain(">You are in</h1>");
    expect(stepTitleOf("You are in")).toBe("You are in"); expect(renderToStaticMarkup(createElement(StepFrame, { title: createElement("span", null, " details ") }, "Body"))).toContain("> details </span>");
  });
});
