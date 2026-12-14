import { describe, expect, test } from "vitest";
import { MemoryPeopleStore } from "../src/store.ts";

describe("platform-store-pending-share-any-app", () => {
  test("platform-store-pending-share-any-app", () => {
    const s = new MemoryPeopleStore();
    await s.putPending({ phoneHash: "h", kind: "share", app: "friends", name: null, age: null, at: 1 });
    expect((await s.getPending("h", "share"))?.app).toBe("friends");
  });
});
