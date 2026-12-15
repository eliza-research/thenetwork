import { describe, expect, test } from "vitest";
import { decryptTrajectoryPayload, encryptTrajectoryPayload } from "../src/trajectory/keyring.ts";

describe("core-keyring-payload-shape", () => {
  test("core-keyring-payload-shape", () => {
    { const key = Buffer.alloc(32, 7); expect(() => encryptTrajectoryPayload([] as never, key, "person:x:v1")).toThrow(); expect(() => encryptTrajectoryPayload(null as never, key, "person:x:v1")).toThrow(); }
    { const key = Buffer.alloc(32, 7); const encoded = encryptTrajectoryPayload({ note: "hi" }, key, "person:x:v1"); expect(decryptTrajectoryPayload(encoded, key, "person:x:v1")).toEqual({ note: "hi" }); }
  });
});
