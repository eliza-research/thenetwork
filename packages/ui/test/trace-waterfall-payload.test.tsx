import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TraceWaterfall, type TraceSpan } from "../src/components/console/TraceWaterfall.tsx";

const span = (input: unknown): TraceSpan => ({
  id: "span-1",
  name: "llm call",
  startMs: 0,
  durationMs: 10,
  status: "ok",
  input,
});

describe("TraceWaterfall payload", () => {
  it("a circular payload is marked, not thrown", () => {
    const input: Record<string, unknown> = { prompt: "hi" };
    input.self = input;
    const html = renderToString(createElement(TraceWaterfall, { spans: [span(input)] }));
    expect(html).toContain("[circular]");
    expect(html).toContain("hi");
  });

  it("a BigInt payload is shown with its n suffix", () => {
    const html = renderToString(createElement(TraceWaterfall, { spans: [span({ tokens: 10n })] }));
    expect(html).toContain("10n");
  });

  it("a shared (not circular) reference is shown twice", () => {
    const shared = { x: 1 };
    const html = renderToString(createElement(TraceWaterfall, { spans: [span({ first: shared, second: shared })] }));
    expect(html).not.toContain("[circular]");
    expect(html.match(/&quot;x&quot;/g)).toHaveLength(2);
  });
});
