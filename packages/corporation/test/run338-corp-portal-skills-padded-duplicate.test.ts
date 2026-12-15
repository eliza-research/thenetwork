import { describe, expect, test } from "vitest";
import { handleNtwrkWorkPortalRequest } from "../src/hiring/portal.ts";

describe("corp-portal-skills-padded-duplicate", () => {
  test("corp-portal-skills-padded-duplicate", async () => {
    let seen: { requiredSkills?: string[] } = {}; const engine = { intakeEmployerRole: (role: never) => { seen = role; return { ok: true, paymentBlindDto: {} }; } } as never;
    await handleNtwrkWorkPortalRequest(engine, { method: "POST", path: "/ntwrk-work/employers/intake", body: { roleId: "r1", employerId: "e1", companyName: "Acme", title: "Eng", requiredSkills: [" Go ", "go", "", "Rust"] } });
    expect(seen.requiredSkills).toEqual(["Go", "Rust"]);
  });
});
