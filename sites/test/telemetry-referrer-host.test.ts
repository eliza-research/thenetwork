import { afterEach, expect, test } from "vitest";
import { captureAttributionFromLocation } from "../../apps/site/src/telemetry.ts";

const visit = (hostname: string, referrer: string) => {
  const store = new Map<string, string>();
  Object.assign(globalThis, {
    window: {
      location: { hostname, search: "", pathname: "/" },
      sessionStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
        removeItem: (k: string) => { store.delete(k); },
      },
    },
    document: { referrer },
  });
  return captureAttributionFromLocation();
};

afterEach(() => {
  Reflect.deleteProperty(globalThis, "window");
  Reflect.deleteProperty(globalThis, "document");
});

test("the site's own host in trailing-dot spelling is not an external referrer", () => {
  expect(visit("ntwrk.party", "https://ntwrk.party./join")?.referrerHost).toBeUndefined();
  expect(visit("ntwrk.party.", "https://ntwrk.party/join")?.referrerHost).toBeUndefined();
  expect(visit("ntwrk.party", "https://NTWRK.PARTY./join")?.referrerHost).toBeUndefined();
});

test("an external referrer host is recorded without its trailing dot", () => {
  expect(visit("ntwrk.party", "https://news.example./story")?.referrerHost).toBe("news.example");
  expect(visit("ntwrk.party", "https://news.example/story")?.referrerHost).toBe("news.example");
  expect(visit("ntwrk.party", "https://sub.ntwrk.party/story")?.referrerHost).toBe("sub.ntwrk.party");
});
