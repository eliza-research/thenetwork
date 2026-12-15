import { describe, expect, test } from "vitest";
import { writePath } from "../src/runtime/files.ts";

describe("core-writepath-null-value", () => {
  test("core-writepath-null-value", async () => {
    { await expect(writePath("/tmp/run352-writepath-null.txt", null as never)).rejects.toThrow(/needs a value/); await expect(writePath("/tmp/run352-writepath-null.txt", undefined as never)).rejects.toThrow(/needs a value/); }
    { await writePath("/tmp/run352-writepath-ok.txt", "hi"); const { readFileSync } = await import("node:fs"); expect(readFileSync("/tmp/run352-writepath-ok.txt", "utf8")).toBe("hi"); }
    { await expect(writePath("/tmp/run352-writepath-num.txt", 42 as never)).rejects.toThrow(/needs a value/); await expect(writePath("/tmp/run352-writepath-obj.txt", {} as never)).rejects.toThrow(/needs a value/); }
  });
});
