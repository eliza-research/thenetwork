import { describe, expect, test } from "vitest";
import { MemoryPeopleStore } from "../src/store.ts";
describe("addConsent normalisation", () => {
  test("padded events store clean and dedupe against clean retries", async () => {
    const store = new MemoryPeopleStore();
    const event = {
      e164: " +12125550144 ", app: null, line: " +12125550100 ",
      state: "opted_out", source: "keyword:stop", ref: " msg1 ", at: 100,
    } as never;
    expect(await store.addConsent(event)).toBe(true);
    expect(store.consent[0]?.e164).toBe("+12125550144");
    expect(store.consent[0]?.line).toBe("+12125550100");
    expect(store.consent[0]?.ref).toBe("msg1");
    expect(await store.addConsent({ ...(event as object), e164: "+12125550144", ref: "msg1" } as never)).toBe(false);
    expect(store.consent).toHaveLength(1);
  });
});
