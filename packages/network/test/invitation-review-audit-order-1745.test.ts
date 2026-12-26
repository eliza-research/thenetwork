import { describe, expect, test } from "vitest";
import { staffInvitationReviewQueue } from "../service/invitation-review.ts";

const user = { id: "staff@example.com", roles: ["reviewer"], grants: [{ role: "reviewer", app: "*" }], via: "sso" } as never;

function fakeTx(failRead: boolean) {
  const queries: string[] = [];
  const tx = (strings: TemplateStringsArray) => {
    const q = strings.join("?");
    queries.push(q);
    if (failRead && q.includes("from platform.member_invitation_reviews")) throw new Error("read failed");
    return Promise.resolve([]);
  };
  (tx as never as { array: (v: unknown) => unknown }).array = (v: unknown) => v;
  return { tx: tx as never, queries };
}

describe("staff invitation review queue audit", () => {
  test("a failed read records no successful audit", async () => {
    const { tx, queries } = fakeTx(true);
    await expect(staffInvitationReviewQueue(tx, "ntwrk" as never, user, 1_700_000_000_000)).rejects.toThrow("read failed");
    expect(queries.some(q => q.includes("insert into network.staff_audit"))).toBe(false);
  });
  test("a successful read is audited before the evidence returns", async () => {
    const { tx, queries } = fakeTx(false);
    await expect(staffInvitationReviewQueue(tx, "ntwrk" as never, user, 1_700_000_000_000)).resolves.toEqual([]);
    const readAt = queries.findIndex(q => q.includes("from platform.member_invitation_reviews"));
    const auditAt = queries.findIndex(q => q.includes("insert into network.staff_audit"));
    expect(readAt).toBeGreaterThanOrEqual(0);
    expect(auditAt).toBeGreaterThan(readAt);
  });
});
