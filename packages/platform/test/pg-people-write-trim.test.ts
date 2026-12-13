import { describe, expect, test } from "vitest";
import { PgPeopleStore } from "../src/pg-store.ts";
describe("PgPeopleStore write trimming", () => {
  test("padded ids reach SQL trimmed on writes", async () => {
    const calls: unknown[][] = [];
    const sql = ((_strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push(values);
      return Promise.resolve([]);
    }) as never;
    const store = new PgPeopleStore(sql);
    await store.putMembership({ app: "ntwrk", personId: " p1 ", memberId: " m1 ", state: "active", review: null, firstName: "A", profile: {}, joinedAt: 1, leftAt: null } as never);
    await store.block(" a ", " b ", "ntwrk" as never, 1);
    await store.suppress(" hash1 ", "opt_out", 1);
    await store.touchPhone(" +12125550144 ", 1);
    const flat = calls.flat();
    expect(flat).toContain("p1");
    expect(flat).toContain("m1");
    expect(flat).toContain("hash1");
    expect(flat).toContain("+12125550144");
    expect(flat).not.toContain(" p1 ");
    expect(flat).not.toContain(" hash1 ");
  });
});
