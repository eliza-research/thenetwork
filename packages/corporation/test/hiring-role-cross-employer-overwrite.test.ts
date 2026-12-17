import { describe, expect, test } from "vitest";
import { HiringComplianceEngine } from "../src/hiring/engine.ts";
import { handleNtwrkWorkPortalRequest } from "../src/hiring/portal.ts";

const intake = (engine: HiringComplianceEngine, body: Record<string, unknown>) =>
  handleNtwrkWorkPortalRequest(engine, {
    method: "POST",
    path: "/ntwrk-work/employers/intake",
    body,
  });

describe("employer role intake ownership", () => {
  test("a different employer cannot overwrite an existing roleId, but the owner can update it", async () => {
    const engine = new HiringComplianceEngine();

    const first = await intake(engine, {
      roleId: "role_1",
      employerId: "emp_a",
      companyName: "Acme",
      title: "Engineer",
    });
    expect(first?.status).toBe(201);

    const hijack = await intake(engine, {
      roleId: "role_1",
      employerId: "emp_b",
      companyName: "Globex",
      title: "Sales Lead",
    });
    expect(hijack?.status).toBe(400);
    expect(hijack?.body.code).toBe("ROLE_OWNED_BY_OTHER_EMPLOYER");

    const roles = engine.listPaymentBlindRoles();
    expect(roles).toHaveLength(1);
    expect(roles[0]?.employerId).toBe("emp_a");
    expect(roles[0]?.companyName).toBe("Acme");
    expect(roles[0]?.title).toBe("Engineer");

    const update = await intake(engine, {
      roleId: "role_1",
      employerId: "emp_a",
      companyName: "Acme",
      title: "Senior Engineer",
    });
    expect(update?.status).toBe(201);
    expect(engine.listPaymentBlindRoles()[0]?.title).toBe("Senior Engineer");
  });
});
