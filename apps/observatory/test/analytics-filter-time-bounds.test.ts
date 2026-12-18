import { describe, expect, test } from "vitest";
import { parseAnalyticsFilter } from "../src/analytics.ts";

const filter = (query: string) => parseAnalyticsFilter(new URL(`https://example.test/api/analytics?${query}`), "ntwrk");

describe("parseAnalyticsFilter time bounds", () => {
  test("a range ending at the epoch is kept, not read as no bound", () => {
    expect(filter("toMs=0")).toMatchObject({ toMs: 0 });
    expect(filter("fromMs=0&toMs=0")).toMatchObject({ fromMs: 0, toMs: 0 });
  });

  test("absent and blank bounds stay absent", () => {
    expect(filter("")).not.toHaveProperty("fromMs");
    expect(filter("")).not.toHaveProperty("toMs");
    expect(filter("fromMs=&toMs=%20")).not.toHaveProperty("fromMs");
    expect(filter("fromMs=&toMs=%20")).not.toHaveProperty("toMs");
  });

  test("ordinary bounds are kept and unusable bounds are dropped", () => {
    expect(filter("fromMs=1000&toMs=2000")).toMatchObject({ fromMs: 1000, toMs: 2000 });
    expect(filter("fromMs=-1&toMs=soon")).not.toHaveProperty("fromMs");
    expect(filter("fromMs=-1&toMs=soon")).not.toHaveProperty("toMs");
  });
});
