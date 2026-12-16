import { describe, expect, test } from "vitest";
import { stagedProxyRotationReceipt } from "./proxy-rotation-receipt.ts";

const receipt = {
  environment: "staging",
  privateReceiptSha256: "a".repeat(64),
  overlap: {
    previousPages: ["ntwrk", "peon"],
    currentPages: ["slop", "friends"],
    apiAndMcpReachedAllSites: true,
    edgeRequiredResponses: 0,
  },
  afterRetirement: { previousBindingRemoved: true, apiAndMcpReachedAllSites: true, edgeRequiredResponses: 0 },
};

describe("staged proxy rotation receipt hash", () => {
  test("an all-zero placeholder receipt hash is not a staged receipt", () => {
    expect(stagedProxyRotationReceipt(JSON.stringify(receipt))).toBe(JSON.stringify(receipt));
    expect(stagedProxyRotationReceipt(JSON.stringify({ ...receipt, privateReceiptSha256: "0".repeat(64) }))).toBeUndefined();
  });
});
