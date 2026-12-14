import { describe, expect, test } from "vitest";
import { rewriteUrlToTwin } from "../src/twin-fetch.ts";

const BASE = "http://127.0.0.1:4900";

describe("rewriteUrlToTwin trailing-dot hosts", () => {
  test("exact, pattern and suffix rules match a trailing-dot host", () => {
    expect(rewriteUrlToTwin("https://api.openai.com./v1/chat/completions", BASE))
      .toEqual({ rewrittenUrl: `${BASE}/llm/openai/v1/chat/completions`, ruleId: "llm_openai" });
    expect(rewriteUrlToTwin("https://www.ycombinator.com./jobs", BASE)?.ruleId).toBe("jobs_yc");
    expect(rewriteUrlToTwin("https://room.livekit.cloud./rtc", BASE)?.ruleId).toBe("corp_video_avatar");
  });

  test("a plain host still rewrites and an unknown host still does not", () => {
    expect(rewriteUrlToTwin("https://api.openai.com/v1/models", BASE)?.ruleId).toBe("llm_openai");
    expect(rewriteUrlToTwin("https://example.com./x", BASE)).toBeNull();
    expect(rewriteUrlToTwin("not a url", BASE)).toBeNull();
  });
});
