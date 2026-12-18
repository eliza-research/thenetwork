import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { CohortMatrix } from "../src/components/console/CohortMatrix.tsx";

describe("CohortMatrix masking", () => {
  test("a cohort of unknown size stays masked", () => {
    const html = renderToStaticMarkup(<CohortMatrix columns={["D1"]} rows={[{ key: "a", label: "Jan", size: Number.NaN, retention: [0.5] }]} />);
    expect(html).not.toContain("50%");
    expect(html).toContain("&lt;5");
  });
  test("a non-finite threshold falls back to the default instead of unmasking small cohorts", () => {
    const html = renderToStaticMarkup(<CohortMatrix columns={["D1"]} minCohortSize={Number.NaN} rows={[{ key: "a", label: "Jan", size: 3, retention: [0.5] }]} />);
    expect(html).not.toContain("50%");
    expect(html).toContain("&lt;5");
  });
  test("a cohort at the threshold still shows its retention", () => {
    const html = renderToStaticMarkup(<CohortMatrix columns={["D1"]} rows={[{ key: "a", label: "Jan", size: 5, retention: [0.5] }]} />);
    expect(html).toContain("50%");
  });
});
