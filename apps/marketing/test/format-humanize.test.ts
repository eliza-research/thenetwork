import { describe, expect, test } from "vitest";
import { humanize } from "../web/format.ts";

describe("humanize", () => {
  test("a word named like an Object.prototype member is an ordinary word", () => {
    expect(humanize("constructor")).toBe("Constructor");
    expect(humanize("lead_constructor")).toBe("Lead Constructor");
  });

  test("known acronyms and ordinary labels are unchanged", () => {
    expect(humanize("api_status")).toBe("API Status");
    expect(humanize("qr_batch")).toBe("QR Batch");
    expect(humanize("pending_review")).toBe("Pending Review");
  });
});
