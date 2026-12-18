import { describe, expect, test } from "vitest";
import { MemoryPeopleStore } from "../src/store.ts";

describe("findPhoneByHash", () => {
  test("returns the most recently verified phone, with e164 breaking a tie", async () => {
    const store = new MemoryPeopleStore();
    await store.createPerson({ id: "person-1", e164: "+12125550182", method: "otp_sms", at: 1000, lowestAge: 31, phoneHash: "hash-1" });
    store.phones.set("+12125550181", { e164: "+12125550181", personId: "person-1", verifiedAt: 1000, method: "otp_sms", lastSeenAt: 1000, hold: null });
    expect((await store.findPhoneByHash("hash-1"))?.e164).toBe("+12125550181");
    store.phones.set("+12125550189", { e164: "+12125550189", personId: "person-1", verifiedAt: 2000, method: "otp_sms", lastSeenAt: 2000, hold: null });
    expect((await store.findPhoneByHash("hash-1"))?.e164).toBe("+12125550189");
  });
});
