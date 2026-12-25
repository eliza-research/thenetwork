import { afterEach, describe, expect, test, vi } from "vitest";
import { readAttributionFromLocation, readStoredAttribution, sendSiteEvent } from "../src/telemetry.ts";

describe("apps/site/src/telemetry hardening", () => {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  afterEach(() => {
    vi.unstubAllGlobals();
    if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
    else Reflect.deleteProperty(globalThis, "window");
    if (prevDocument) Object.defineProperty(globalThis, "document", prevDocument);
    else Reflect.deleteProperty(globalThis, "document");
    if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
    else Reflect.deleteProperty(globalThis, "navigator");
  });

  test("strips percent-encoded email PII and malformed percent escapes from pathname", () => {
    Object.defineProperty(globalThis, "window", {
      value: {
        location: { search: "", pathname: "/invite/alex%40example.com", hostname: "ntwrk.party", protocol: "https:" },
        sessionStorage: { getItem: () => null },
      },
      writable: true,
      configurable: true,
    });
    Object.defineProperty(globalThis, "document", { value: { cookie: "", referrer: "" }, writable: true, configurable: true });
    expect(readAttributionFromLocation()).toBeUndefined();

    (globalThis.window as { location: { pathname: string } }).location.pathname = "/invite/%E0%A4%A";
    expect(readAttributionFromLocation()).toBeUndefined();
  });

  test("degrades gracefully when document.cookie throws SecurityError and falls back to fetch when sendBeacon throws", () => {
    const fetchSpy = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    vi.stubGlobal("fetch", fetchSpy);

    Object.defineProperty(globalThis, "window", {
      value: {
        location: { search: "", pathname: "/", hostname: "ntwrk.party", protocol: "https:" },
        sessionStorage: {
          getItem: () => {
            throw new Error("storage blocked");
          },
        },
      },
      writable: true,
      configurable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: {
        get cookie() {
          throw new Error("SecurityError");
        },
        referrer: "",
      },
      writable: true,
      configurable: true,
    });
    Object.defineProperty(globalThis, "navigator", {
      value: {
        sendBeacon: () => {
          throw new TypeError("sendBeacon failed");
        },
      },
      writable: true,
      configurable: true,
    });

    expect(readStoredAttribution()).toBeUndefined();
    expect(sendSiteEvent("site_visit")).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
