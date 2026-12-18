import { describe, expect, test } from "vitest";
import { FunnelChart } from "../src/components/console/FunnelChart.tsx";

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

const render = (counts: number[]) =>
  collect(FunnelChart({ steps: counts.map((count, i) => ({ key: String(i), label: `S${i}`, count })) })).join(" ");

describe("FunnelChart counts", () => {
  test("a non-finite first count does not poison every bar", () => {
    const text = render([Number.NaN, 10, 5]);
    expect(text).not.toContain("NaN");
    expect(text).toContain("scaleX(0)");
    expect(text).toContain("scaleX(1)");
    expect(text).toContain("scaleX(0.5)");
    expect(text).toContain("100%");
  });

  test("an infinite or negative count reads as zero", () => {
    const text = render([10, Number.POSITIVE_INFINITY, -3]);
    expect(text).not.toContain("Infinity");
    expect(text).not.toContain("-3");
    expect(text).toContain("scaleX(1)");
  });

  test("finite counts keep their shares", () => {
    const text = render([10, 5]);
    expect(text).toContain("scaleX(1)");
    expect(text).toContain("scaleX(0.5)");
    expect(text).toContain("50%");
  });
});
