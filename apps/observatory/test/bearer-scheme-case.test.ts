import { describe, expect, test } from "vitest";
import { authenticate } from "../src/staff.ts";

const tokens = new Map([["staff-token-0123456789", new Set(["admin" as const])]]);
const request = (authorization: string) => new Request("https://observatory.example/api/me", { headers: { authorization } });

describe("staff bearer scheme", () => {
  test("the scheme reads in any case", () => {
    for (const scheme of ["Bearer", "bearer", "BEARER", "BeArEr"]) {
      const result = authenticate(request(`${scheme} staff-token-0123456789`), { tokens });
      expect("user" in result && result.user.roles).toEqual(["admin"]);
    }
  });

  test("another scheme or a wrong token still refuses", () => {
    for (const header of ["Basic staff-token-0123456789", "Bearerx staff-token-0123456789", "bearer wrong-token", "bearer"]) {
      const result = authenticate(request(header), { tokens });
      expect("status" in result && result.status).toBe(401);
    }
  });
});
