import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-pem-key", () => {
  test("corp-classify-pem-key", () => {
    expect(classifyAffectedPaths(["certs/server.pem"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["deploy/id_rsa"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["certs/client.key"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["deploy/id_ed25519"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["certs/client.p12"]).pathClass).toBe("CiOrLockfile");
  });
});
