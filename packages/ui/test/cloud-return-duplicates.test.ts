import { Window } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { takeCloudReturn } from "../src/lib/stepLink.ts";

let restoreWindow: (() => void) | undefined;

beforeEach(() => {
  const win = new Window({ url: "https://ntwrk.party/lanes" });
  const saved = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { value: win, configurable: true });
  restoreWindow = () => {
    if (saved) Object.defineProperty(globalThis, "window", saved);
    else Reflect.deleteProperty(globalThis, "window");
  };
});

afterEach(() => {
  restoreWindow?.();
  restoreWindow = undefined;
});

const at = (path: string) => window.history.replaceState(null, "", path);

describe("takeCloudReturn duplicate error values", () => {
  it("does not let the first of conflicting values decide the return", () => {
    at("/lanes?error=sign_in_expired&error=sign_in_refused&keep=1#step");
    expect(takeCloudReturn()).toBe("CloudReturnNone");
    expect(window.location.search).toBe("?keep=1");
    expect(window.location.hash).toBe("#step");

    at("/lanes?error=unknown&error=sign_in_expired");
    expect(takeCloudReturn()).toBe("CloudReturnNone");
    expect(window.location.search).toBe("");
  });

  it("keeps a repeated identical value and ordinary single values", () => {
    at("/lanes?error=sign_in_expired&error=sign_in_expired");
    expect(takeCloudReturn()).toBe("CloudReturnExpired");

    at("/lanes?error=sign_in_unavailable");
    expect(takeCloudReturn()).toBe("CloudReturnUnavailable");

    at("/lanes?error=unknown");
    expect(takeCloudReturn()).toBe("CloudReturnNone");

    at("/lanes");
    expect(takeCloudReturn()).toBe("CloudReturnNone");
  });
});
