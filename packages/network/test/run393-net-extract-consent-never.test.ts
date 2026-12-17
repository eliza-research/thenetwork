import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-consent-never", () => {
  test("net-extract-consent-never", () => {
    expect(validateUnderstood({ consent: "never" }).consent).toBe("no");
    expect(validateUnderstood({ consent: "yes" }).consent).toBe("yes");
  });
});
