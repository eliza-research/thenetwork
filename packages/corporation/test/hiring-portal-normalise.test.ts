import { describe, expect, test } from "vitest";
import { handleNtwrkWorkPortalRequest } from "../src/hiring/portal.ts";
describe("hiring portal normalisation", () => {
  test("enum casing, city and skill lists are normalised on intake", async () => {
    let captured: Record<string, unknown> | undefined;
    const engine = {
      intakeEmployerRole: (role: Record<string, unknown>) => {
        captured = role;
        return { ok: true, paymentBlindDto: {} };
      },
    } as never;
    const res = await handleNtwrkWorkPortalRequest(engine, {
      method: "POST", path: "/ntwrk-work/employers/intake",
      body: {
        roleId: "r1", employerId: "e1", companyName: "Acme", title: "Engineer", city: "NYC",
        workMode: "REMOTE", seniority: "Staff", requiredSkills: [" ts ", "ts", " go "], niceSkills: [],
      },
    });
    expect(res?.status).toBe(201);
    expect(captured?.city).toBe("nyc");
    expect(captured?.workMode).toBe("remote");
    expect(captured?.seniority).toBe("staff");
    expect(captured?.requiredSkills).toEqual(["ts", "go"]);
  });
});
