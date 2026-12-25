import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

describe("LeakGuard EVM wallet addresses", () => {
  test.each([
    "send it to 0xde0B295669a9FD93d5F28D9Ec85E40f4cb697BAe",
    "send it to 0x0000000000000000000000000000000000000000",
    "send it to 0x de0b 2956 69a9 fd93 d5f2 8d9e c85e 40f4 cb69 7bae",
  ])("blocks a wallet address: %s", text => {
    expect(findLeaks(text)).toContain("contact:wallet_address");
  });

  test.each([
    "the 0x1234 flag is set",
    "hash 0xde0b295669a9fd93d5f28d9ec85e40f4cb697ba is truncated",
    "hash 0xde0b295669a9fd93d5f28d9ec85e40f4cb697bae1 is longer than an address",
    "hash 0x de0b 2956 69a9 fd93 d5f2 8d9e c85e 40f4 cb69 7ba is truncated",
    "a 5 minute walk from the station",
  ])("keeps non-address mentions clean: %s", text => {
    expect(findLeaks(text)).toEqual([]);
  });
});
