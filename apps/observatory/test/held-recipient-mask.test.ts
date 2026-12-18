import { afterEach, describe, expect, test, vi } from "vitest";
import { ServiceClient } from "../src/sources/service.ts";

afterEach(() => vi.unstubAllGlobals());

async function heldRecipients(tos: string[]): Promise<(string | undefined)[]> {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      ok: true,
      items: tos.map((to, i) => ({ id: `leak:${i}`, kind: "relay", to, reasons: ["contact"] })),
    }),
  );
  const client = new ServiceClient({ url: "http://127.0.0.1:9", token: "test-token" });
  const res = await client.held("staff-1", "leak");
  if (!res.ok) throw new Error(res.error);
  return res.items.map((item) => item.to);
}

describe("held text recipient masking", () => {
  test("non-phone recipients are masked like phone numbers", async () => {
    const masked = await heldRecipients([
      "+12125550142",
      "alice@example.com",
      "chat:12345",
      "@alice",
      "555-014",
    ]);
    expect(masked).toEqual(["…42", "…om", "…45", "…ce", "…14"]);
    expect(masked.join(" ")).not.toContain("alice");
    expect(masked.join(" ")).not.toContain("example");
  });

  test("an already masked recipient stays as it is", async () => {
    expect(await heldRecipients(["…07"])).toEqual(["…07"]);
  });
});
