import { describe, expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LanePicker, laneLegendOf } from "../src/components/LanePicker.tsx";

describe("ui-lanepicker-padded-legend", () => {
  test("ui-lanepicker-padded-legend", () => {
    expect(laneLegendOf("  Pick your lanes  ")).toBe("Pick your lanes"); expect(renderToStaticMarkup(createElement(LanePicker, { legend: "  Pick your lanes  " }))).toContain(">Pick your lanes</legend>");
    expect(laneLegendOf("   ")).toBe("What you're open to"); expect(laneLegendOf("Pick your lanes")).toBe("Pick your lanes");
  });
});
