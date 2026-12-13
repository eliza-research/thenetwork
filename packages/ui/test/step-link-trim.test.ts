// spec/oneStepPage.md, "The link stays in the fragment, and only the home-help link is kept across Cloud sign-in"
import { afterEach, describe, expect, it, vi } from "vitest";
import { keepLinkFragment, takeCloudReturn, takeKeptFragment } from "../src/lib/stepLink.ts";

const STORY = `spec/oneStepPage.md, "The link stays in the fragment, and only the home-help link is kept across Cloud sign-in"`;

const stubWindow = (search: string, stored: Record<string, string> = {}) => {
  const replaceState = vi.fn();
  const sessionStorage = {
    getItem: (key: string) => stored[key] ?? null,
    setItem: (key: string, value: string) => {
      stored[key] = value;
    },
    removeItem: (key: string) => {
      delete stored[key];
    },
  };
  vi.stubGlobal("window", {
    location: { search, hash: "", pathname: "/home-help" },
    history: { state: null, replaceState },
    sessionStorage,
  });
  return { replaceState, stored };
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe(`step link trimming (${STORY})`, () => {
  it("a padded Cloud return error reads as its canonical value", () => {
    stubWindow("?error=%20sign_in_expired%20");
    expect(takeCloudReturn()).toBe("CloudReturnExpired");
  });

  it("an exact Cloud return error is unchanged and an unknown padded one is still none", () => {
    stubWindow("?error=sign_in_unavailable");
    expect(takeCloudReturn()).toBe("CloudReturnUnavailable");
    stubWindow("?error=%20sign_in_nope%20");
    expect(takeCloudReturn()).toBe("CloudReturnNone");
  });

  it("a blank fragment is not kept and a padded one is kept trimmed", () => {
    const { stored } = stubWindow("");
    keepLinkFragment("home-help", "   ");
    expect(stored).toEqual({});
    keepLinkFragment("home-help", " abc123 ");
    expect(stored).toEqual({ "step-link:home-help": "abc123" });
    expect(takeKeptFragment("home-help")).toBe("abc123");
  });

  it("a padded kept fragment reads back trimmed and blank reads as none", () => {
    stubWindow("", { "step-link:home-help": " abc123 " });
    expect(takeKeptFragment("home-help")).toBe("abc123");
    stubWindow("", { "step-link:home-help": "   " });
    expect(takeKeptFragment("home-help")).toBe("");
  });
});
