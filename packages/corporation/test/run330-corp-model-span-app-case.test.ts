import { describe, expect, test } from "vitest";
import { classifySpanDataDomain } from "../src/model-flywheel.ts";

describe("corp-model-span-app-case", () => {
  test("corp-model-span-app-case", () => {
    expect(classifySpanDataDomain({ app: "Friends" } as never, "ApprovedAdultCoordinationOutcome" as never)).toBe("FriendsPrivateDm"); expect(classifySpanDataDomain({ app: " SLOP " } as never)).toBe("SlopPrivateDm");
    expect(classifySpanDataDomain({ app: "friends" } as never)).toBe("FriendsPrivateDm"); expect(classifySpanDataDomain({ app: "peon" } as never)).toBe("ApprovedAdultCoordinationOutcome");
  });
});
