import { describe, expect, test } from "vitest";
import { BlooioApiError, BlooioClient } from "../src/blooio/client.ts";

// The read-only endpoints promise typed data. A 200 whose envelope has no
// usable `data` used to resolve as undefined (or a page whose data is a
// string), so the caller crashed later, far from the malformed response.
// The send path already treats an unusable receipt body as an error; the
// read path must too.
const clientReturning = (body: unknown) =>
  new BlooioClient({
    apiKey: "synthetic-test-key",
    fetch: async () => Response.json(body, { status: 200 }),
  });

describe("BlooioClient read-only envelope validation", () => {
  test("getMe without a data record is an API error, not undefined", async () => {
    await expect(clientReturning({}).getMe()).rejects.toBeInstanceOf(BlooioApiError);
    await expect(clientReturning({ data: "nope" }).getMe()).rejects.toBeInstanceOf(BlooioApiError);
    await expect(clientReturning(null).getMe()).rejects.toBeInstanceOf(BlooioApiError);
  });

  test("listNumbers without a data array is an API error", async () => {
    await expect(clientReturning({ data: {} }).listNumbers()).rejects.toBeInstanceOf(BlooioApiError);
  });

  test("a page whose data is not an array, or whose cursor fields are mistyped, is an API error", async () => {
    await expect(clientReturning({ data: "nope" }).listChannels()).rejects.toBeInstanceOf(BlooioApiError);
    await expect(clientReturning({ data: [], has_more: "yes" }).listWebhooks()).rejects.toBeInstanceOf(BlooioApiError);
    await expect(clientReturning({ data: [], next_cursor: 7 }).listChannels()).rejects.toBeInstanceOf(BlooioApiError);
  });

  test("well-formed envelopes still pass through", async () => {
    await expect(
      clientReturning({ data: { auth_type: "api_key", valid: true, organization_id: "org_1" } }).getMe(),
    ).resolves.toMatchObject({ organization_id: "org_1" });
    await expect(clientReturning({ data: [], has_more: false, next_cursor: null }).listChannels()).resolves.toEqual({
      data: [],
      has_more: false,
      next_cursor: null,
    });
  });
});
