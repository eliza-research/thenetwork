import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("validateUnderstood work remoteOk string boolean", () => {
  test("reads a string boolean like the boolean it names", () => {
    expect(validateUnderstood({ work: { remoteOk: "true" } }).work).toEqual({ remoteOk: true });
    expect(validateUnderstood({ work: { remoteOk: " True " } }).work).toEqual({ remoteOk: true });
    expect(validateUnderstood({ work: { remoteOk: "false" } }).work).toEqual({ remoteOk: false });
    expect(validateUnderstood({ work: { mode: "jobs", remoteOk: "false" } }).work)
      .toEqual({ mode: "jobs", remoteOk: false });
  });

  test("the boolean and null forms still read as before", () => {
    expect(validateUnderstood({ work: { remoteOk: true } }).work).toEqual({ remoteOk: true });
    expect(validateUnderstood({ work: { remoteOk: false } }).work).toEqual({ remoteOk: false });
    expect(validateUnderstood({ work: { remoteOk: null } }).work).toBeUndefined();
  });

  test("a different value still throws instead of being guessed", () => {
    expect(() => validateUnderstood({ work: { remoteOk: "yes" } })).toThrow("bad_work_remote");
    expect(() => validateUnderstood({ work: { remoteOk: 1 } })).toThrow("bad_work_remote");
  });
});
