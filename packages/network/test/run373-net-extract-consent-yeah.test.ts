import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-consent-yeah", () => {
  test("net-extract-consent-yeah", () => {
    expect(validateUnderstood({ consent: "yeah" }).consent).toBe("yes");
    expect(validateUnderstood({ consent: "yes" }).consent).toBe("yes");
  });
});
