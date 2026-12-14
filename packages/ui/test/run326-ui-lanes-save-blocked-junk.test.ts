import { describe, expect, test } from "vitest";
import { saveLanes } from "../src/api/lanes.ts";

describe("ui-lanes-save-blocked-junk", () => {
  test("ui-lanes-save-blocked-junk", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ blocked: [null, 7, ""] }), { status: 200 })) as never;
    await expect(saveLanes([], [])).resolves.toMatchObject({ answer: "SaveOk" });
    globalThis.fetch = (async () => new Response(JSON.stringify({ blocked: ["dating"] }), { status: 200 })) as never;
    await expect(saveLanes([], [])).resolves.toMatchObject({ answer: "SavePartialBlocked" });
  });
});
