import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { quintShardHash } from "./ci-hash.ts";

describe("quintShardHash", () => {
  test("a shard naming a model with no file is refused, not hashed without it", () => {
    const tree = mkdtempSync(join(tmpdir(), "ci-hash-quint-"));
    try {
      const model = join(tree, "spec/models/known_model.md");
      mkdirSync(dirname(model), { recursive: true });
      writeFileSync(model, "# known\n");
      expect(quintShardHash(["known_model"], tree)).toMatch(/^[0-9a-f]{24}$/);
      expect(() => quintShardHash(["missing_model"], tree)).toThrow("spec/models/missing_model.md");
      expect(() => quintShardHash(["known_model", "missing_model"], tree)).toThrow("spec/models/missing_model.md");
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  });
});
