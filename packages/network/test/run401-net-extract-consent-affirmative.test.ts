import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-consent-affirmative", () => {
  test("net-extract-consent-affirmative", () => {
    expect(validateUnderstood({ consent: "affirmative" }).consent).toBe("yes");
    expect(validateUnderstood({ consent: "yes" }).consent).toBe("yes");
    expect(validateUnderstood({ consent: "negative" }).consent).toBe("no");
    expect(validateUnderstood({ consent: "Negative." }).consent).toBe("no");
    expect(validateUnderstood({ consent: "affirmative." }).consent).toBe("yes");
    expect(() => validateUnderstood({ consent: "maybe" })).toThrow("bad_consent");
  });
});
