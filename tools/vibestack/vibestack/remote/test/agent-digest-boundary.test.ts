import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { agentDigest } from "../agent.ts";

test("an agent file cannot spell the next file in the digest", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-digest-"));
  try {
    const one = path.join(dir, "one");
    const two = path.join(dir, "two");
    fs.mkdirSync(one);
    fs.mkdirSync(two);
    // One file whose bytes embed the separator, the next name and more bytes.
    fs.writeFileSync(path.join(one, "a.ts"), "x\0b.ts\0y");
    fs.writeFileSync(path.join(two, "a.ts"), "x");
    fs.writeFileSync(path.join(two, "b.ts"), "y");
    expect(agentDigest([path.join(one, "a.ts")])).not.toBe(
      agentDigest([path.join(two, "a.ts"), path.join(two, "b.ts")]),
    );
    // The same set still digests the same way twice.
    expect(agentDigest([path.join(two, "a.ts"), path.join(two, "b.ts")])).toBe(
      agentDigest([path.join(two, "a.ts"), path.join(two, "b.ts")]),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
