import { describe, expect, test } from "vitest";
import { readStepSession } from "../src/api/stepPages.ts";

describe("ui-step-session-blank-masked", () => {
  test("ui-step-session-blank-masked", async () => {
    (globalThis as { fetch?: unknown }).fetch = async () => ({ status: 200, headers: { get: () => null }, json: async () => ({ phoneMasked: "   " }) }); expect(await readStepSession()).toBe("SessionUnreadable");
    (globalThis as { fetch?: unknown }).fetch = async () => ({ status: 200, headers: { get: () => null }, json: async () => ({ phoneMasked: "(•••) •••-0132" }) }); expect(await readStepSession()).toBe("SessionSignedIn");
  });
});
