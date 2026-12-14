import { describe, expect, test } from "vitest";
import { handleNtwrkWorkPortalRequest } from "../src/hiring/portal.ts";

const intake = async (verifiedEmployer: unknown) => {
  let captured: { verifiedEmployer?: boolean } = {};
  const engine = {
    intakeEmployerRole: (role: { verifiedEmployer: boolean }) => {
      captured = role;
      return { ok: true, paymentBlindDto: {} };
    },
  };
  const res = await handleNtwrkWorkPortalRequest(engine as never, {
    method: "POST",
    path: "/ntwrk-work/employers/intake",
    body: {
      roleId: "role-1", employerId: "emp-1", companyName: "Example", title: "Engineer",
      ...(verifiedEmployer === undefined ? {} : { verifiedEmployer }),
    },
  });
  expect(res?.status).toBe(201);
  return captured.verifiedEmployer;
};

describe("portal verifiedEmployer value", () => {
  test("false spellings intake as unverified", async () => {
    expect(await intake(false)).toBe(false);
    expect(await intake("false")).toBe(false);
    expect(await intake(" FALSE ")).toBe(false);
    expect(await intake(0)).toBe(false);
  });

  test("a true value and an omitted field keep the current reading", async () => {
    expect(await intake(true)).toBe(true);
    expect(await intake(undefined)).toBe(true);
  });
});
