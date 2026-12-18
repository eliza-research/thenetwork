import { afterEach, describe, expect, test } from "vitest";
import { captureAttributionFromLocation } from "../src/telemetry.ts";

const store = new Map<string, string>();

function visit(referrer: string, hostname = "ntwrk.party") {
  store.clear();
  const g = globalThis as Record<string, unknown>;
  g.window = {
    location: { search: "", pathname: "/", hostname },
    sessionStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    },
  };
  g.document = { referrer };
  return captureAttributionFromLocation();
}

afterEach(() => {
  const g = globalThis as Record<string, unknown>;
  delete g.window;
  delete g.document;
});

describe("captureAttributionFromLocation referrer host", () => {
  test("this site under its root-dot spelling is not an external referrer", () => {
    expect(visit("https://ntwrk.party./join")?.referrerHost).toBeUndefined();
    expect(visit("https://ntwrk.party/join", "ntwrk.party.")?.referrerHost).toBeUndefined();
  });

  test("an external referrer is stored without its root dot", () => {
    expect(visit("https://example.com./post")?.referrerHost).toBe("example.com");
    expect(visit("https://example.com/post")?.referrerHost).toBe("example.com");
  });
});
