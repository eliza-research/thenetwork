// spec/oneStepPage.md, "The sign-in moves as the browser join sign-in does"
import { afterEach, describe, expect, it, vi } from "vitest";
import { startStepCode } from "../src/api/stepPages.ts";

const NOW = Date.UTC(2026, 11, 13, 15, 45, 0); // Sun, 13 Dec 2026 15:45:00 GMT

function answer429(retryAfter: string | null) {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(JSON.stringify({ error: "rate_limited" }), {
        status: 429,
        headers: retryAfter === null ? {} : { "retry-after": retryAfter },
      }),
    ),
  );
  return startStepCode("+15551234567");
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("step page retry-after", () => {
  it("keeps the delay-seconds form as whole seconds", async () => {
    await expect(answer429("90")).resolves.toEqual({
      answer: "SignInAnswerRateLimited",
      retryAfterSeconds: 90,
    });
  });

  it("reads the HTTP-date form against now", async () => {
    await expect(answer429("Sun, 13 Dec 2026 15:46:30 GMT")).resolves.toEqual({
      answer: "SignInAnswerRateLimited",
      retryAfterSeconds: 90,
    });
  });

  it("reads a past HTTP-date as no wait left", async () => {
    await expect(answer429("Sun, 13 Dec 2026 15:44:00 GMT")).resolves.toEqual({
      answer: "SignInAnswerRateLimited",
      retryAfterSeconds: 0,
    });
  });

  it("drops a date whose weekday disagrees or that rolls over", async () => {
    await expect(answer429("Mon, 13 Dec 2026 15:46:30 GMT")).resolves.toEqual({
      answer: "SignInAnswerRateLimited",
    });
    await expect(answer429("Sun, 31 Feb 2026 15:46:30 GMT")).resolves.toEqual({
      answer: "SignInAnswerRateLimited",
    });
  });

  it("drops an unreadable retry-after", async () => {
    await expect(answer429("soon")).resolves.toEqual({
      answer: "SignInAnswerRateLimited",
    });
  });
});
