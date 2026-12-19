import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { CohortMatrix } from "../src/components/console/CohortMatrix.tsx";

const base = {
  columns: ["D1"],
  rows: [{ key: "jan", label: "Jan", size: 40, retention: [0.5] }],
};

describe("CohortMatrix", () => {
  test("a blank driver title falls back to the label", () => {
    const html = renderToStaticMarkup(
      <CohortMatrix {...base} drivers={[{ key: "a", label: "Fast replies", liftPct: 2, title: "   " }]} />,
    );
    expect(html).toContain('title="Fast replies"');
  });
  test("a real driver title still shows, trimmed", () => {
    const html = renderToStaticMarkup(
      <CohortMatrix {...base} drivers={[{ key: "a", label: "Fast replies", liftPct: 2, title=" Replies within a day " }]} />,
    );
    expect(html).toContain('title="Replies within a day"');
  });
});
