import { describe, expect, test } from "vitest";
import { homeHrefOrRoot } from "../src/components/BlockedStep.tsx";

describe("ui-blockedstep-blank-home-href", () => {
  test("ui-blockedstep-blank-home-href", () => {
    expect(homeHrefOrRoot("")).toBe("/");
    expect(homeHrefOrRoot("   ")).toBe("/");
    expect(homeHrefOrRoot(" /home ")).toBe("/home");
    expect(homeHrefOrRoot("/home")).toBe("/home");
  });
});
