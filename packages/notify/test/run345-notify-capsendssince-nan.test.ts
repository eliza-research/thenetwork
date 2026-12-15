import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-capsendssince-nan", () => {
  test("notify-capsendssince-nan", async () => {
    { await expect(new MemoryNotifyStore().capSendsSince("p1", Number.NaN)).rejects.toThrow(/finite since/); }
    { await expect(new MemoryNotifyStore().capSendsSince("p1", 0)).resolves.toEqual([]); }
  });
});
