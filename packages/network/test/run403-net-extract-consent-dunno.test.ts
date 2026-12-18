import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-consent-dunno", () => {
  test("net-extract-consent-dunno", () => {
    expect(validateUnderstood({ consent: "dunno" }).consent).toBe("unclear");
    expect(validateUnderstood({ consent: "yes" }).consent).toBe("yes");
  });
});
