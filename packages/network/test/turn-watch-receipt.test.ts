import { describe, expect, it } from "vitest";
import { receiptOf } from "../service/turn-watch.ts";

describe("turn-watch receipt outcome", () => {
  it("reads the recorded outcomes", () => {
    expect(receiptOf(null)).toBe("NoReceipt");
    expect(receiptOf("unknown")).toBe("ReceiptUnknown");
    expect(receiptOf("rejected")).toBe("ReceiptRejected");
    expect(receiptOf("accepted")).toBe("ReceiptAccepted");
  });

  it("refuses an outcome named like an Object member", () => {
    expect(() => receiptOf("constructor")).toThrow("unexpected receipt outcome");
    expect(() => receiptOf("toString")).toThrow("unexpected receipt outcome");
    expect(() => receiptOf("hasOwnProperty")).toThrow("unexpected receipt outcome");
  });
});
