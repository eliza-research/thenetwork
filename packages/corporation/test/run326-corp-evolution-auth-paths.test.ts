import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-evolution-auth-paths", () => {
  test("corp-evolution-auth-paths", () => {
    expect(classifyAffectedPaths(["packages/mcp/src/oauth-handler.ts"]).pathClass).toBe("ConsentOrLeak"); expect(classifyAffectedPaths(["src/auth/session.ts"]).tier).toBe("Tier2Protected");
    expect(classifyAffectedPaths(["src/author-bio.ts"]).pathClass).toBe("RoutineFeature"); expect(classifyAffectedPaths(["src/authentication.ts"]).pathClass).toBe("ConsentOrLeak"); expect(classifyAffectedPaths(["src/authorization.ts"]).pathClass).toBe("ConsentOrLeak"); expect(classifyAffectedPaths(["packages/core/src/guard.ts"]).pathClass).toBe("ConsentOrLeak");
  });
});
