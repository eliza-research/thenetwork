import { describe, expect, test } from "vitest";
import { humanize } from "../web/format.ts";

describe("humanize", () => {
  test("does not resolve acronyms through Object.prototype", () => {
    expect(humanize("constructor_name")).toBe("Constructor Name");
    expect(humanize("Constructor")).toBe("Constructor");
  });

  test("still expands known acronyms and capitalizes other words", () => {
    expect(humanize("api_key")).toBe("API Key");
    expect(humanize("usdc_payout_status")).toBe("USDC Payout Status");
    expect(humanize("normal_label")).toBe("Normal Label");
  });
});
