import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Segments } from "../src/components/console/Segments.tsx";

describe("Segments", () => {
  test("the same option value twice is one choice, keeping the first label", () => {
    const html = renderToStaticMarkup(
      <Segments
        aria-label="Range"
        options={[
          { value: "week", label: "Week" },
          { value: "month", label: "Month" },
          { value: "week", label: "Week again" },
        ]}
      />,
    );
    expect(html).toContain("Week");
    expect(html).toContain("Month");
    expect(html).not.toContain("Week again");
  });
});
