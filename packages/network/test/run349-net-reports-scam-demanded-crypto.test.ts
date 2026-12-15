import { describe, expect, test } from "vitest";
import { reportKindOf } from "../src/reports.ts";

describe("net-reports-scam-demanded-crypto", () => {
  test("net-reports-scam-demanded-crypto", () => {
    expect(reportKindOf("he demanded crypto")).toBe("scam");
    expect(reportKindOf("she demanded money")).toBe("scam");
    expect(reportKindOf("he demanded an apology")).toBe("other");
  });
});
