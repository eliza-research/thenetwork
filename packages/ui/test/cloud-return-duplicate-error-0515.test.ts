import { afterEach, describe, expect, test, vi } from "vitest";
import { takeCloudReturn } from "../src/lib/stepLink.ts";

function stubWindow(search: string) {
  const replaceState = vi.fn();
  vi.stubGlobal("window", {
    location: { search, pathname: "/join", hash: "#x" },
    history: { state: null, replaceState },
  });
  return replaceState;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("takeCloudReturn", () => {
  test("a known return still reads as itself and the query is cleaned", () => {
    const replaceState = stubWindow("?error=sign_in_expired&keep=1");
    expect(takeCloudReturn()).toBe("CloudReturnExpired");
    expect(replaceState).toHaveBeenCalledWith(null, "", "/join?keep=1#x");
  });

  test("an unknown first duplicate does not hide a known second value", () => {
    stubWindow("?error=bogus&error=sign_in_refused&keep=1");
    expect(takeCloudReturn()).toBe("CloudReturnRefused");
  });

  test("only unknown values read as no return", () => {
    stubWindow("?error=bogus&error=also-bogus");
    expect(takeCloudReturn()).toBe("CloudReturnNone");
  });
});
