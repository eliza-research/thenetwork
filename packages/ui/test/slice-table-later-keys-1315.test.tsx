import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { SliceExplorer } from "../src/components/console/SliceExplorer.tsx";

describe("SliceExplorer table", () => {
  test("a key that first appears in a later row gets its column", () => {
    const html = renderToStaticMarkup(
      <SliceExplorer
        metrics={[{ value: "events", label: "Events" }]}
        dimensions={[{ value: "lane", label: "Lane" }]}
        query={{ metric: "events", groupBy: "lane", granularity: "1d", chartType: "table" }}
        onQueryChange={() => {}}
        rows={[{ lane: "love", events: 1 }, { lane: "career", events: 2, extra: 3 }]}
      />,
    );
    expect(html).toContain("extra");
    expect(html).toContain(">3<");
    expect(html).toContain("career");
  });
});
