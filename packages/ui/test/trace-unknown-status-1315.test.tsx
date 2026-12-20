import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { TraceWaterfall } from "../src/components/console/TraceWaterfall.tsx";

describe("TraceWaterfall", () => {
  test("a span whose status is not a known one still renders, marked unknown", () => {
    const html = renderToStaticMarkup(
      <TraceWaterfall spans={[{ id: "a", name: "Mystery span", startMs: 0, durationMs: 10, status: "mystery" as never }]} />,
    );
    expect(html).toContain("Mystery span");
    expect(html).toContain("Unknown");
  });

  test("a known status still reads as itself", () => {
    const html = renderToStaticMarkup(
      <TraceWaterfall spans={[{ id: "a", name: "Fine span", startMs: 0, durationMs: 10, status: "ok" }]} />,
    );
    expect(html).toContain("Fine span");
    expect(html).toContain("OK");
  });
});
