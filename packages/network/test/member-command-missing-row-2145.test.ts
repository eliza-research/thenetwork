import { describe, expect, test } from "vitest";
import { memberCommandOwner } from "../service/member-command.ts";

const app = { id: "ntwrk" } as never;
const owner = { app, memberId: "m1", e164: "+12125550101" };
const binding = { person: { id: "p1" }, membership: { memberId: "m1" } };
const accounts = { activeMembership: async () => binding } as never;
const txReturning = (rows: unknown[]) => (async () => rows) as never;

describe("memberCommandOwner missing member row", () => {
  test("an active binding with no live member row resolves to no owner", async () => {
    expect(await memberCommandOwner(txReturning([]), accounts, owner)).toBeUndefined();
  });

  test("a live member row still resolves to its owner", async () => {
    const member = { home_city: "nyc", home_area: null, prefs: {}, participation_state: "active" };
    const got = await memberCommandOwner(txReturning([member]), accounts, owner);
    expect(got?.member).toEqual(member);
    expect(got?.person).toEqual(binding.person);
  });
});
