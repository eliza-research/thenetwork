import { describe, expect, test } from "vitest";
import { CohortMatrix } from "../src/components/console/CohortMatrix.tsx";

const collect = (node: unknown, out: string[] = []): string[] => {
  if (typeof node === "string" || typeof node === "number") out.push(String(node));
  else if (Array.isArray(node)) node.forEach((kid) => collect(kid, out));
  else if (node && typeof node === "object") {
    const el = node as { props?: Record<string, unknown> };
    if (el.props) {
      if (typeof el.props["aria-label"] === "string") out.push(el.props["aria-label"]);
      const style = el.props["style"] as { transform?: string } | undefined;
      if (style?.transform) out.push(style.transform);
      collect(el.props["children"], out);
    }
  }
  return out;
};

const text = (size: number, minCohortSize?: number) =>
  collect(CohortMatrix({ columns: ["D7"], rows: [{ key: "a", label: "Jan", size, retention: [0.5] }], minCohortSize })).join(" ");

describe("CohortMatrix masking", () => {
  test("a non-finite cohort size is masked, not shown", () => {
    expect(text(Number.NaN)).toContain("<5");
    expect(text(Number.NaN)).not.toContain("50%");
    expect(text(Number.POSITIVE_INFINITY)).not.toContain("50%");
  });

  test("a non-finite threshold falls back to the default instead of unmasking", () => {
    expect(text(3, Number.NaN)).toContain("<5");
    expect(text(3, Number.NaN)).not.toContain("50%");
  });

  test("finite sizes keep the usual masking", () => {
    expect(text(4)).not.toContain("50%");
    expect(text(10)).toContain("50%");
  });
});
