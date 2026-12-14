import { describe, expect, test } from "vitest";
import { exportAnalyticsPayload } from "../src/analytics.ts";

describe("exportAnalyticsPayload duplicate columns", () => {
  test("a repeated column name is exported once, in first-seen order", () => {
    const { body } = exportAnalyticsPayload(
      { columns: ["city", "count", "city", "count"], rows: [{ city: "nyc", count: 5 }] },
      "csv",
    );
    expect(body).toBe("city,count\nnyc,5");
  });
  test("distinct columns keep their order and values", () => {
    const { body } = exportAnalyticsPayload(
      { columns: ["count", "city"], rows: [{ city: "nyc", count: 5 }, { city: "sf", count: 2 }] },
      "csv",
    );
    expect(body).toBe("count,city\n5,nyc\n2,sf");
  });
});
