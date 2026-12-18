import { describe, expect, test } from "vitest";
import { exportAnalyticsPayload } from "../src/analytics.ts";

describe("exportAnalyticsPayload csv cells", () => {
  test("a cell opening with a pipe is neutralized like a formula cell", () => {
    const { body } = exportAnalyticsPayload(
      {
        columns: ["city", "count"],
        rows: [
          { city: "|5+5|' /C calc'!A0", count: 3 },
          { city: "  |5+5|' /C calc'!A0", count: 1 },
          { city: "nyc", count: 5 },
        ],
      },
      "csv",
    );
    expect(body).toContain("'|5+5|' /C calc'!A0");
    expect(body).toContain("'  |5+5|' /C calc'!A0");
    expect(body).toContain("nyc,5");
  });

  test("a pipe inside a cell is left alone", () => {
    const { body } = exportAnalyticsPayload(
      { columns: ["city"], rows: [{ city: "a|b" }] },
      "csv",
    );
    expect(body).toContain("a|b");
    expect(body).not.toContain("'a|b");
  });
});
