// Terminal join telemetry: the event must carry the stored attribution, and the
// attribution must be gone afterwards (apps/site/src/telemetry.ts).
import { afterEach, describe, expect, test } from "vitest";
import { readStoredAttribution, sendSiteEventAndClearAttribution } from "../src/telemetry.ts";

function setup() {
  const store = new Map<string, string>();
  const bodies: Promise<string>[] = [];
  Object.assign(globalThis, {
    window: {
      location: { pathname: "/join", hostname: "peon.biz", search: "" },
      sessionStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
        removeItem: (key: string) => store.delete(key),
      },
    },
  });
  Object.assign(globalThis, {
    navigator: {
      sendBeacon: (_url: string, blob: Blob) => {
        bodies.push(blob.text());
        return true;
      },
    },
  });
  store.set("tn_attr_v1", JSON.stringify({ utmSource: "meta", utmCampaign: "spring", ref: "friend1" }));
  return { bodies };
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, "window");
  Reflect.deleteProperty(globalThis, "navigator");
});

describe("sendSiteEventAndClearAttribution", () => {
  test("join_underage_declined keeps utm/ref attribution, then clears it", async () => {
    const { bodies } = setup();
    expect(sendSiteEventAndClearAttribution("join_underage_declined", { app: "peon" })).toBe(true);
    const payload = JSON.parse(await bodies[0]) as Record<string, string>;
    expect(payload).toMatchObject({
      event: "join_underage_declined",
      app: "peon",
      utmSource: "meta",
      utmCampaign: "spring",
      ref: "friend1",
    });
    expect(readStoredAttribution()).toBeUndefined();
  });

  test("signup_verified keeps attribution, then clears it", async () => {
    const { bodies } = setup();
    expect(sendSiteEventAndClearAttribution("signup_verified", { app: "peon" })).toBe(true);
    const payload = JSON.parse(await bodies[0]) as Record<string, string>;
    expect(payload).toMatchObject({ event: "signup_verified", utmSource: "meta", ref: "friend1" });
    expect(readStoredAttribution()).toBeUndefined();
  });
});
