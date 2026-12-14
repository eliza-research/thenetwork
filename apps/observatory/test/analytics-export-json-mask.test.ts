import { describe, expect, test } from "vitest";
import { exportAnalyticsPayload } from "../src/analytics.ts";

describe("exportAnalyticsPayload JSON masking", () => {
  test("a SQL result exported as JSON masks contact details like the CSV export", () => {
    const data = {
      columns: ["city", "note"],
      rows: [{ city: "nyc", note: "reach maya@example.com" }],
    };
    const { body, contentType } = exportAnalyticsPayload(data, "json");
    expect(contentType).toBe("application/json; charset=utf-8");
    expect(body).not.toContain("maya@example.com");
    expect(body).toContain("nyc");
  });
});
