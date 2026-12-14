import { describe, expect, test } from "vitest";
import { CohortMatrix, type CohortRow } from "../src/components/console/CohortMatrix.tsx";

function texts(node: unknown, out: string[] = []): string[] {
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) texts(child, out);
    return out;
  }
  if (node !== null && typeof node === "object" && "props" in node) {
    const props = (node as { props: Record<string, unknown> }).props;
    if (typeof props["aria-label"] === "string") out.push(props["aria-label"]);
    texts(props.children, out);
  }
  return out;
}

function render(rows: CohortRow[], minCohortSize = 5): string[] {
  return texts(CohortMatrix({ columns: ["D7"], rows, minCohortSize }));
}

describe("CohortMatrix masking fails closed on an unusable size", () => {
  test("non-finite and fractional cohort sizes stay masked", () => {
    for (const size of [Number.NaN, Number.POSITIVE_INFINITY, 5.5, -3]) {
      const rendered = render([{ key: "a", label: "Jan", size, retention: [0.5] }]);
      expect(rendered).toContain("<5");
      expect(rendered).not.toContain("50%");
      expect(rendered.join(" ")).not.toContain("NaN");
      expect(rendered.join(" ")).not.toContain("Infinity");
    }
    const badThreshold = render([{ key: "a", label: "Jan", size: 3, retention: [0.5] }], Number.NaN);
    expect(badThreshold).toContain("<5");
    expect(badThreshold).not.toContain("50%");
  });

  test("sizes at and above the threshold still show retention", () => {
    expect(render([{ key: "a", label: "Jan", size: 5, retention: [0.5] }])).toContain("50%");
    expect(render([{ key: "a", label: "Jan", size: 120, retention: [0.25] }])).toContain("25%");
    const below = render([{ key: "a", label: "Jan", size: 4, retention: [0.5] }]);
    expect(below).toContain("<5");
    expect(below).not.toContain("50%");
  });
});
