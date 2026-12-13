import { expect, test } from "vitest";
import { ObservatoryCorporationRuntime } from "../src/corporation.ts";

test("flywheel shred refuses a memberId/keyId pair that names two different members", async () => {
  const runtime = new ObservatoryCorporationRuntime();
  await runtime.seedInitialState();
  const statusOf = (memberId: string) =>
    runtime.buildOverview("game").domains.modelFlywheel.trackedKeys.find(k => k.memberId === memberId)?.status;
  expect(statusOf("adult_maya_01")).toBe("KeyActive");
  expect(statusOf("adult_devon_02")).toBe("KeyActive");

  const mismatched = await runtime.shredFlywheelMember({
    memberId: "adult_maya_01",
    keyId: "fw_key_adult_devon_02",
  });
  expect(mismatched).toMatchObject({ ok: false, status: 400, code: "MEMBER_KEY_MISMATCH" });
  expect(statusOf("adult_maya_01")).toBe("KeyActive");
  expect(statusOf("adult_devon_02")).toBe("KeyActive");

  const matched = await runtime.shredFlywheelMember({
    memberId: "adult_devon_02",
    keyId: "fw_key_adult_devon_02",
  });
  expect(matched).toMatchObject({ ok: true, memberId: "adult_devon_02", keyId: "fw_key_adult_devon_02" });
  expect(statusOf("adult_devon_02")).toBe("KeyErasureShredded");
  expect(statusOf("adult_maya_01")).toBe("KeyActive");
});
