import { describe, expect, test } from "vitest";
import { parseRoles, ssoGrants } from "../src/staff.ts";

describe("ssoGrants email casing", () => {
  test("finds configured grants when the identity provider returns a mixed-case email", () => {
    const roles = parseRoles("Admin@Example.com:admin@ntwrk");
    expect(ssoGrants(" ADMIN@example.COM ", { roles })).toEqual([{ role: "admin", app: "ntwrk" }]);
  });

  test("asks the stored role source with the same normalized email", () => {
    const roles = parseRoles("admin@example.com:admin@ntwrk");
    const stored = {
      grants: (email: string) => email === "admin@example.com"
        ? [{ role: "reviewer" as const, app: "ntwrk" as const }]
        : [],
    };
    expect(ssoGrants("Admin@Example.com", { roles, stored })).toEqual([
      { role: "admin", app: "ntwrk" },
      { role: "reviewer", app: "ntwrk" },
    ]);
  });
});
