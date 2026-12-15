import { describe, expect, test } from "vitest";
import { findContactKinds } from "../src/guard.ts";

describe("core-guard-social-apps", () => {
  test("core-guard-social-apps", () => {
    { expect(findContactKinds("my bereal is maya")).toContain("handle"); expect(findContactKinds("my hinge is maya")).toContain("handle"); expect(findContactKinds("my twitch is maya")).toContain("handle"); expect(findContactKinds("find me on reddit as maya")).toContain("handle"); }
    { expect(findContactKinds("my garden is sunny")).not.toContain("handle"); expect(findContactKinds("my instagram is maya")).toContain("handle"); }
  });
});
