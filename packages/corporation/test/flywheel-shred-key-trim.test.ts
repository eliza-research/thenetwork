import { describe, expect, test } from "vitest";
import { ModelFlywheelEngine } from "../src/model-flywheel.ts";
describe("ModelFlywheelEngine shred trimming", () => {
  test("a padded key id still shreds the key", async () => {
    const engine = new ModelFlywheelEngine();
    const key = await engine.registerAdultKey("adult_a", 29, "key_a");
    expect(key.ok).toBe(true);
    const shredded = await engine.shredKey(" key_a ");
    expect(shredded.ok).toBe(true);
    expect(engine.getKey("key_a")?.status).toBe("KeyErasureShredded");
    expect(await engine.decryptRecord(" missing ")).toBeUndefined();
  });
});
