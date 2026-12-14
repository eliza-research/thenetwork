import { describe, expect, it } from "vitest";
import { handleUtilityWeb } from "./utility.ts";

describe("twin webmail mail detail", () => {
  it("a malformed percent escape in the mail id is a 404, not a thrown URIError", async () => {
    const url = new URL("http://x/web/mail/%E0%A4%A");
    const res = await handleUtilityWeb({ state: { emailMessages: new Map() } } as never, new Request(url), url);
    expect(res?.response.status).toBe(404);
  });
});
