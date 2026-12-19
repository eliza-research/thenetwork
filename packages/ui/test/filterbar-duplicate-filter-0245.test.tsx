import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { FilterBar } from "../src/components/console/FilterBar.tsx";

describe("FilterBar", () => {
  test("a repeated filter shows once", () => {
    const html = renderToStaticMarkup(
      <FilterBar
        drawerOpen
        tab="ReviewTab"
        items={[
          { filterKey: "BoroughKey", label: "Borough", control: <span>First</span> },
          { filterKey: "BoroughKey", label: "Borough", control: <span>Second</span> },
          { filterKey: "MembersKey", label: "Members", control: <span>Members</span> },
        ]}
      />,
    );
    expect(html.match(/role="group"/g)).toHaveLength(2);
    expect(html).toContain("First");
    expect(html).not.toContain("Second");
  });
});
