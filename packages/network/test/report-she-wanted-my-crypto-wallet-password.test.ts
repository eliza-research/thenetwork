import { describe, expect, test } from "vitest";
import { checkInConcern, reportKindOf } from "../src/reports.ts";

describe("report-she-wanted-my-crypto-wallet-password", () => {
  test("report-she-wanted-my-crypto-wallet-password", () => {
    expect(reportKindOf("She wanted my crypto wallet password")).toBe("scam");
    expect(reportKindOf("He asked to borrow money")).toBe("scam");
  });
});
