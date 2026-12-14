import { describe, expect, test } from "vitest";
import { BlooioClient } from "../src/blooio/client.ts";

describe("blooio-client-api-key-padding", () => {
  test("blooio-client-api-key-padding", () => {
    const seen: string[] = []; const fetch = async (_u: string, init?: RequestInit) => { seen.push(String((init?.headers as Record<string,string>).Authorization)); return new Response(JSON.stringify({ data: {} }), { status: 200 }); };
    await new BlooioClient({ apiKey: "  key-123  ", fetch: fetch as never }).getMe();
    expect(seen).toEqual(["Bearer key-123"]);
  });
});
