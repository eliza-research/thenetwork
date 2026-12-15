import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-consent-boolean", () => {
  test("net-extract-consent-boolean", () => {
    expect(validateUnderstood({ consent: true }).consent).toBe("yes");
    expect(validateUnderstood({ consent: false }).consent).toBe("no");
  });
});
