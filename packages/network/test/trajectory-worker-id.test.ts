import { describe, expect, test } from "vitest";
import { trajectoryWorkerId } from "../service/trajectory.ts";

describe("trajectoryWorkerId", () => {
  test("a blank instance env does not shadow the replica id", () => {
    expect(trajectoryWorkerId(undefined, { NETWORK_SERVICE_INSTANCE: "  ", RAILWAY_REPLICA_ID: "replica-7" })).toBe("replica-7");
    expect(trajectoryWorkerId("", { NETWORK_SERVICE_INSTANCE: "", RAILWAY_REPLICA_ID: "replica-7" })).toBe("replica-7");
  });

  test("a configured id wins and is trimmed", () => {
    expect(trajectoryWorkerId(" worker-a ", { NETWORK_SERVICE_INSTANCE: "instance-b" })).toBe("worker-a");
    expect(trajectoryWorkerId(undefined, { NETWORK_SERVICE_INSTANCE: " instance-b " })).toBe("instance-b");
  });

  test("falls back to the process id when nothing is set", () => {
    expect(trajectoryWorkerId(undefined, {})).toBe(`backend-${process.pid}`);
  });
});
