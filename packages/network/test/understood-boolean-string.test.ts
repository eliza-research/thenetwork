import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("validateUnderstood boolean strings", () => {
  test("a true/false string reads like the boolean it names", () => {
    expect(validateUnderstood({ eventAsk: true }).eventAsk).toBe(true);
    expect(validateUnderstood({ eventAsk: "true" }).eventAsk).toBe(true);
    expect(validateUnderstood({ eventAsk: " False " }).eventAsk).toBeUndefined();
    expect(validateUnderstood({ work: { remoteOk: "false" } }).work?.remoteOk).toBe(false);
    expect(validateUnderstood({ work: { remoteOk: "TRUE" } }).work?.remoteOk).toBe(true);
  });

  test("a yes/no string still throws instead of being guessed", () => {
    expect(() => validateUnderstood({ eventAsk: "yes" })).toThrow("bad_event_ask");
    expect(() => validateUnderstood({ work: { remoteOk: "yes" } })).toThrow("bad_work_remote");
    expect(() => validateUnderstood({ eventAsk: 1 })).toThrow("bad_event_ask");
  });
});
