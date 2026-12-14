import { describe, expect, test } from "vitest";
import { redactLogError } from "../src/server.ts";

describe("redactLogError", () => {
  test("redacts compound credential parameter names in relative URLs and fragments", () => {
    const marker = "visiblevalue";
    const cases = [
      `/oauth/callback?access_token=${marker}&ok=1`,
      `/oauth/callback?api_key=${marker}&ok=1`,
      `/oauth/callback?apikey=${marker}&ok=1`,
      `/oauth/callback?client_secret=${marker}&ok=1`,
      `/oauth/callback#refresh_token=${marker}`,
      `/oauth/callback?token=${marker}&ok=1`,
    ];

    for (const input of cases) {
      const out = redactLogError(new Error(`upstream failed for ${input}`));
      expect(out).not.toContain(marker);
      expect(out).toContain("[redacted]");
    }
  });

  test("leaves benign parameters whose names merely contain a credential word", () => {
    const input = "/oauth/callback?monkey=banana&author=alice&keyboard=us";
    expect(redactLogError(new Error(input))).toContain(input);
  });
});
