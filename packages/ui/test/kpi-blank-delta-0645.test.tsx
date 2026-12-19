import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Kpi } from "../src/components/console/Kpi.tsx";

describe("Kpi delta", () => {
  test("a blank delta value shows no empty readout", () => {
    for (const value of ["", "   "]) {
      expect(renderToStaticMarkup(<Kpi label="Members" value="42" delta={{ value }} />)).not.toContain("text-xs");
    }
  });
  test("a real delta still shows, trimmed", () => {
    expect(renderToStaticMarkup(<Kpi label="Members" value="42" delta={{ value: "  +14%  " }} />)).toContain("+14%");
  });
});
