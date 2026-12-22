import { afterEach, expect, test, vi } from "vitest";
import { captureAttributionFromLocation, readStoredAttribution } from "../src/telemetry.ts";

function stubWindow(search: string, stored?: Record<string, string>) {
  const store = new Map<string, string>();
  if (stored) store.set("tn_attr_v1", JSON.stringify(stored));
  vi.stubGlobal("window", {
    location: { search, pathname: "/join", hostname: "example.test" },
    sessionStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    },
  });
  return store;
}

afterEach(() => { vi.unstubAllGlobals(); });

test("capture drops email and phone-like attribution values", () => {
  stubWindow("?utm_source=person@example.com&utm_medium=sms&ref=%2B1%20555%20123%204567");
  const attr = captureAttributionFromLocation();
  expect(attr?.utmSource).toBeUndefined();
  expect(attr?.ref).toBeUndefined();
  expect(attr?.utmMedium).toBe("sms");
  expect(readStoredAttribution()).toEqual(attr);
});

test("capture keeps dated campaign and QR batch values", () => {
  stubWindow("?utm_campaign=2026-12-22-launch&qr=QR-20261222");
  const attr = captureAttributionFromLocation();
  expect(attr?.utmCampaign).toBe("2026-12-22-launch");
  expect(attr?.qrBatch).toBe("QR-20261222");
});

test("pre-stored PII is removed on the next capture", () => {
  const store = stubWindow("", { utmSource: "person@example.com", utmCampaign: "launch", ref: "+1 555 123 4567" });
  const attr = captureAttributionFromLocation();
  expect(attr?.utmSource).toBeUndefined();
  expect(attr?.ref).toBeUndefined();
  expect(attr?.utmCampaign).toBe("launch");
  expect(store.get("tn_attr_v1")).not.toContain("person@example.com");
  expect(store.get("tn_attr_v1")).not.toContain("555");
});
