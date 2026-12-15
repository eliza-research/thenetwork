import { describe, expect, test } from "vitest";
import { allVersionedContactHmacs, normalizeContactValue, SuppressionSync } from "../src/pacing/compliance.ts";

describe("core-normalize-contact-kind-case", () => {
  test("core-normalize-contact-kind-case", () => {
    { expect(normalizeContactValue(" Email " as never, " A@Example.COM ")).toBe("a@example.com"); expect(normalizeContactValue("sms" as never, "someone")).toBeNull(); }
    { expect(normalizeContactValue("handle", "@Someone")).toBe("someone"); expect(normalizeContactValue("email", "a@example.com")).toBe("a@example.com"); }
    { const keys = [{ version: "v1", secret: "s3cret" }] as never; expect(allVersionedContactHmacs("Email" as never, "a@example.com", keys)).toEqual(allVersionedContactHmacs("email", "a@example.com", keys)); }
    { const sync = new SuppressionSync({ keys: [{ version: "v1", secret: "s3cret" }] } as never); sync.suppress({ kind: "PHONE", value: "+1 555 123 4567", scope: "global", reason: "stop", source: "test" } as never); expect(sync.check({ kind: "phone", value: "+15551234567" }).suppressed).toBe(true); }
  });
});
