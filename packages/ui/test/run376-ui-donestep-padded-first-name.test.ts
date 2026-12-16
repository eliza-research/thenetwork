import { describe, expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DoneStep, doneTitleOf } from "../src/components/DoneStep.tsx";

describe("ui-donestep-padded-first-name", () => {
  test("ui-donestep-padded-first-name", () => {
    expect(doneTitleOf("  Sam  ")).toBe("You’re in, Sam."); expect(renderToStaticMarkup(createElement(DoneStep, { firstName: "  Sam  " }))).toContain("You’re in, Sam.");
    expect(doneTitleOf("Sam")).toBe("You’re in, Sam."); expect(doneTitleOf("Jo")).toBe("You’re in, Jo.");
  });
});
