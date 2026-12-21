import { describe, expect, test } from "vitest";
import { exportAnalyticsPayload } from "../src/analytics.ts";

describe("exportAnalyticsPayload with malformed SQL rows", () => {
  test("a null or non-object row exports as empty cells, not a crash", () => {
    const { body } = exportAnalyticsPayload(
      { columns: ["city", "count"], rows: [null, "nyc", 42, { city: "nyc", count: 5 }] },
      "csv",
    );
    expect(body).toBe("city,count\n,\n,\n,\nnyc,5");
  });
  test("a non-string column is dropped, not stated as an object", () => {
    const { body } = exportAnalyticsPayload(
      { columns: ["city", { name: "count" }, null], rows: [{ city: "nyc" }] },
      "csv",
    );
    expect(body).toBe("city\nnyc");
  });
});
