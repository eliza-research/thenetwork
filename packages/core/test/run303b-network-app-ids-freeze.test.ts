import { describe, expect, test } from "vitest";
import { NETWORK_APP_IDS } from "../src/svc/contract.ts";

describe("network app ids freeze", () => {
  test("the app id list is frozen", () => {
    expect(Object.isFrozen(NETWORK_APP_IDS)).toBe(true);
    expect(() => (NETWORK_APP_IDS as unknown as string[]).push("evil")).toThrow();
    expect(NETWORK_APP_IDS).toEqual(["ntwrk", "slop", "peon", "friends"]);
  });
});
