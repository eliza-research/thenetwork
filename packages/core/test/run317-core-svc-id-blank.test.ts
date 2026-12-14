import { describe, expect, test } from "vitest";
import { svcSign } from "../src/svc/svc-auth.ts";

describe("core-svc-id-blank", () => {
  test("core-svc-id-blank", () => {
    await expect(svcSign("s".repeat(40), { method: "POST", path: "/x", id: "   ", body: "" })).rejects.toThrow();
    await expect(svcSign("s".repeat(40), { method: "POST", path: "/x", id: "req-1", body: "" })).resolves.toBeDefined();
  });
});
