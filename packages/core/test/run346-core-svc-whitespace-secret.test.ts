import { describe, expect, test } from "vitest";
import { svcSign } from "../src/svc/svc-auth.ts";

describe("core-svc-whitespace-secret", () => {
  test("core-svc-whitespace-secret", async () => {
    { await expect(svcSign("                ", { method: "POST", path: "/x", id: "r1", body: "" })).rejects.toThrow(); }
    { const headers = await svcSign("0123456789abcdef", { method: "POST", path: "/x", id: "r1", body: "", nowS: 1767225600 }); expect(headers["x-ntwrk-svc-sig"]).toMatch(/^[0-9a-f]{64}$/); }
  });
});
