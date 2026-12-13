import { describe, expect, test } from "vitest";
import { SeedInvitations } from "../src/seed-invitations.ts";
describe("seed invitation token trimming", () => {
  test("a padded valid token reaches the lookup; a blank token does not", async () => {
    const seed = new SeedInvitations("test-secret", () => 1000);
    let calls = 0;
    const tx = (() => { calls += 1; return Promise.resolve([]); }) as never;
    const token = Buffer.alloc(32, 7).toString("base64url");
    expect(await seed.findRecipient(tx, { app: "ntwrk" as never, token: ` ${token} `, e164: "+12125550144" })).toBeUndefined();
    expect(calls).toBe(1);
    expect(await seed.findRecipient(tx, { app: "ntwrk" as never, token: "   ", e164: "+12125550144" })).toBeUndefined();
    expect(calls).toBe(1);
  });
});
