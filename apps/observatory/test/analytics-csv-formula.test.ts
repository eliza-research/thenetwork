import { describe, expect, test } from "vitest";
import { exportAnalyticsPayload } from "../src/analytics.ts";

describe("exportAnalyticsPayload neutralizes formula cells behind leading whitespace", () => {
  test("a SQL result cell starting with spaces and = is quoted with a leading apostrophe", () => {
    const { body, contentType } = exportAnalyticsPayload(
      {
        columns: ["city", "count"],
        rows: [
          { city: "  =SUM(A1:A2)", count: 3 },
          { city: "  +7+7", count: 1 },
          { city: "nyc", count: 5 },
        ],
      },
      "csv",
    );
    expect(contentType).toBe("text/csv; charset=utf-8");
    expect(body).toContain("'  =SUM(A1:A2)");
    expect(body).toContain("'  +7+7");
    expect(body).toContain("nyc");
    expect(body).not.toContain("\n  =SUM(A1:A2)");
  });
});
