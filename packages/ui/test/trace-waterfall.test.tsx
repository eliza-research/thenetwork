import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TraceWaterfall } from "../src/components/console/TraceWaterfall.tsx";

describe("TraceWaterfall non-finite span fields", () => {
  it("one corrupt span does not turn every bar and total into NaN", () => {
    const html = renderToStaticMarkup(
      <TraceWaterfall
        spans={[
          { id: "bad", name: "corrupt", startMs: Number.NaN, durationMs: Number.POSITIVE_INFINITY, status: "error", tokens: Number.NaN, costUsd: Number.NaN },
          { id: "ok", name: "healthy", startMs: 100, durationMs: 50, status: "ok", tokens: 12 },
        ]}
      />,
    );
    expect(html).not.toContain("NaN");
    expect(html).not.toContain("Infinity");
    expect(html).toContain("healthy");
    expect(html).toContain("12 tok");
  });
});
