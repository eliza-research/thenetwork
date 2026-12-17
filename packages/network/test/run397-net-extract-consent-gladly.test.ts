import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-consent-gladly", () => {
  test("net-extract-consent-gladly", () => {
    expect(validateUnderstood({ consent: "gladly" }).consent).toBe("yes");
    expect(validateUnderstood({ consent: "yes" }).consent).toBe("yes");
  });
});
