import { describe, expect, test } from "vitest";
import { summarizeConnectedSources } from "../src/packs/network/judgeContext.ts";

describe("eng-connected-sources-top-scalar", () => {
  test("eng-connected-sources-top-scalar", () => {
    expect(summarizeConnectedSources({ "api key": "sk-secret", platform: "spotify", github: { platform: "github", handle: "ada" } }, 1000)).toEqual({ platform: "spotify", github: { platform: "github" } });
    expect(summarizeConnectedSources({ connected: true, note: "private" }, 1000)).toEqual({ connected: true });
  });
});
