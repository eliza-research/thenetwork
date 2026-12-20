import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { FilterBar } from "../src/components/console/FilterBar.tsx";

describe("FilterBar blank names", () => {
  test("a blank item label names no group and shows no blank label", () => {
    const html = renderToStaticMarkup(
      <FilterBar drawerOpen tab="ReviewTab" items={[{ filterKey: "BoroughKey", label: "   ", control: <span>All</span> }]} />,
    );
    expect(html).not.toContain('aria-label="   "');
    expect(html).toContain("All");
  });

  test("a blank reset label still names the button", () => {
    const html = renderToStaticMarkup(
      <FilterBar drawerOpen tab="ReviewTab" items={[]} onReset={() => {}} resetLabel=" " />,
    );
    expect(html).toContain("Reset");
  });

  test("real names are kept", () => {
    const html = renderToStaticMarkup(
      <FilterBar
        drawerOpen
        tab="ReviewTab"
        items={[{ filterKey: "BoroughKey", label: "Borough", control: <span>All</span> }]}
        onReset={() => {}}
        resetLabel="Clear filters"
      />,
    );
    expect(html).toContain('aria-label="Borough"');
    expect(html).toContain("Clear filters");
  });
});
