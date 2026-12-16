import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-work-remote-ok-snake", () => {
  test("net-extract-work-remote-ok-snake", () => {
    expect(validateUnderstood({ work: { mode: "jobs", remote_ok: true } }).work?.remoteOk).toBe(true);
  });
});
