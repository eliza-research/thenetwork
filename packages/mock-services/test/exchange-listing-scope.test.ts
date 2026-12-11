import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("exchange listing scope", () => {
  const servers: MockServicesServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop(true);
    }
  });

  it("refuses inquiries, offers, and bookings for unknown or other-site listings", async () => {
    const mock = await startMockServices({ seed: 202 });
    servers.push(mock);
    const post = async (path: string, body: Record<string, unknown>) => {
      const res = await fetch(`${mock.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    const phantom = await post("/exchange/zillow/v1/contact", {
      listingId: "zil_1",
      name: "Alex",
      message: "Can we tour?",
    });
    assert.equal(phantom.status, 404, "zillow contact for an unknown listing must not be recorded as sent");
    assert.equal(phantom.json.error, "listing_not_found");

    const crossSite = await post("/exchange/zillow/v1/contact", {
      listingId: "ex_nyc_01",
      name: "Alex",
      message: "Can we tour?",
    });
    assert.equal(crossSite.status, 404, "a StreetEasy listing must not accept a Zillow contact");

    const phantomBooking = await post("/exchange/peerspace/v1/bookings", {
      spaceId: "ps_missing",
      name: "Host",
      message: "Space booking request",
    });
    assert.equal(phantomBooking.status, 404, "peerspace booking for an unknown space must not be pending approval");

    const phantomOffer = await post("/exchange/offerup/v1/offers", {
      listingId: "ou_missing",
      name: "Buyer",
      offerCents: 10_000,
    });
    assert.equal(phantomOffer.status, 404, "offerup offer for an unknown item must not be recorded as sent");

    const valid = await post("/exchange/zillow/v1/contact", {
      listingId: "ex_nyc_04",
      name: "Alex",
      message: "Can we tour?",
    });
    assert.equal(valid.status, 201, "zillow contact for a real zillow listing still succeeds");
  });
});
