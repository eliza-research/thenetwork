import { describe, expect, it } from "vitest";
import { orderSpans, type TraceSpan } from "../src/components/console/TraceWaterfall.tsx";

const span = (partial: Partial<TraceSpan> & Pick<TraceSpan, "id" | "name">): TraceSpan => ({
  startMs: 0,
  durationMs: 10,
  status: "ok",
  ...partial,
});

describe("orderSpans", () => {
  it("keeps both spans when two spans share an id", () => {
    const ordered = orderSpans([
      span({ id: "a", name: "first", startMs: 0 }),
      span({ id: "a", name: "second", startMs: 20 }),
    ]);
    expect(ordered.map((entry) => entry.span.name)).toEqual(["first", "second"]);
  });

  it("expands a child of a duplicated id only once", () => {
    const ordered = orderSpans([
      span({ id: "a", name: "first", startMs: 0 }),
      span({ id: "a", name: "second", startMs: 20 }),
      span({ id: "b", parentId: "a", name: "child", startMs: 5 }),
    ]);
    expect(ordered.map((entry) => entry.span.name)).toEqual(["first", "child", "second"]);
  });
});
