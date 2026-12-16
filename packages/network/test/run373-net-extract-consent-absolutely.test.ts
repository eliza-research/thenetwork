import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-consent-absolutely", () => {
  test("net-extract-consent-absolutely", () => {
    expect(validateUnderstood({ consent: "absolutely" }).consent).toBe("yes");
    expect(validateUnderstood({ consent: "yes" }).consent).toBe("yes");
  });
});
