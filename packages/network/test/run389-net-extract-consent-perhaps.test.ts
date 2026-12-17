import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-consent-perhaps", () => {
  test("net-extract-consent-perhaps", () => {
    expect(validateUnderstood({ consent: "perhaps" }).consent).toBe("unclear");
    expect(validateUnderstood({ consent: "yes" }).consent).toBe("yes");
  });
});
