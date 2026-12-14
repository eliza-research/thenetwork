import { describe, expect, test } from "vitest";
import { classifySpanDataDomain } from "../src/model-flywheel.ts";

describe("corp-flywheel-span-app-case", () => {
  test("corp-flywheel-span-app-case", () => {
    expect(classifySpanDataDomain({ app: "Friends" } as never)).toBe("FriendsPrivateDm");
    expect(classifySpanDataDomain({ app: " slop " } as never)).toBe("SlopPrivateDm");
  });
});
