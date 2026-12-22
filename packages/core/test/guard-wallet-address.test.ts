import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

describe("LeakGuard bitcoin wallet addresses", () => {
  test.each([
    "send it to bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq",
    "send it to BC1QAR0SRRR7XFKVY5L643LYDNW9RE59GTZZWF5MDQ",
    "send it to bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0",
  ])("blocks a wallet address: %s", text => {
    expect(findLeaks(text)).toContain("contact:wallet_address");
  });

  test.each([
    "order bc1 is ready",
    "the bc1qar0srrr sample is truncated",
    "a 5 minute walk from the station",
  ])("keeps non-address mentions clean: %s", text => {
    expect(findLeaks(text)).toEqual([]);
  });
});
