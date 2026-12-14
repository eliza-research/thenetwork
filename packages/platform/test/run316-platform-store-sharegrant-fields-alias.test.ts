import { describe, expect, test } from "vitest";
import { MemoryPeopleStore } from "../src/store.ts";

describe("platform-store-sharegrant-fields-alias", () => {
  test("platform-store-sharegrant-fields-alias", () => {
    const s = new MemoryPeopleStore();
    const fields = ["first_name"];
    await s.putShareGrant({ personId: "p1", fromApp: "slop", toApp: "friends", fields, grantedAt: 1, revokedAt: null });
    fields.push("city");
    expect((await s.shareGrants("p1"))[0]?.fields).toEqual(["first_name"]);
  });
});
