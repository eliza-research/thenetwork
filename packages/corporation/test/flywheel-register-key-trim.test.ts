import { describe, expect, test } from "vitest";
import { ModelFlywheelEngine } from "../src/model-flywheel.ts";
describe("ModelFlywheelEngine key registration trimming", () => {
  test("padded ids store clean and cannot duplicate a key", async () => {
    const engine = new ModelFlywheelEngine();
    const key = await engine.registerAdultKey(" adult_a ", 29, " key_a ");
    expect(key.ok).toBe(true);
    if (!key.ok) return;
    expect(key.key.keyId).toBe("key_a");
    expect(key.key.memberId).toBe("adult_a");
    const dup = await engine.registerAdultKey("adult_b", 33, " key_a ");
    expect(dup.ok).toBe(false);
    expect(engine.listKeys("adult_a")).toHaveLength(1);
  });
});
