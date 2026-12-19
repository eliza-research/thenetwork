import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { KpiGrid } from "../src/components/console/KpiGrid.tsx";

describe("KpiGrid", () => {
  test("no numbers shows no empty grid", () => {
    expect(renderToStaticMarkup(<KpiGrid>   </KpiGrid>)).toBe("");
  });

  test("a real number still sits in the grid", () => {
    const html = renderToStaticMarkup(
      <KpiGrid>
        <div>42</div>
      </KpiGrid>,
    );
    expect(html).toContain("grid");
    expect(html).toContain("42");
  });
});
