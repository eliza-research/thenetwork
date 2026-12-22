import { expect, test } from "vitest";
import { exportAnalyticsPayload } from "../src/analytics.ts";

test("the same analytics CSV column listed twice is exported once", () => {
  const { body } = exportAnalyticsPayload(
    {
      columns: ["city", "city", "app"],
      rows: [{ city: "nyc", app: "ntwrk" }],
      truncated: false,
    },
    "csv",
  );
  expect(body).toBe("city,app\nnyc,ntwrk");
});
