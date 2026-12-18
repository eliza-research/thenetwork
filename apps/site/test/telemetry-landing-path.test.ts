import { expect, test, vi } from "vitest";
import { captureAttributionFromLocation, sendSiteEvent } from "../src/telemetry.ts";

test("a site event carries the stored landing path", () => {
  const store = new Map<string, string>();
  let sent = "";
  vi.stubGlobal("window", {
    location: { search: "?utm_source=qr", pathname: "/landing", hostname: "example.test" },
    sessionStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    },
  });
  vi.stubGlobal("document", { referrer: "" });
  vi.stubGlobal("navigator", { sendBeacon: (_url: string, blob: Blob) => { void blob.text().then(text => { sent = text; }); return true; } });
  try {
    expect(captureAttributionFromLocation()?.landingPath).toBe("/landing");
    (window.location as { pathname: string }).pathname = "/join";
    expect(sendSiteEvent("site_visit")).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
  return vi.waitFor(() => expect(JSON.parse(sent)).toMatchObject({ path: "/join", landingPath: "/landing" }));
});
