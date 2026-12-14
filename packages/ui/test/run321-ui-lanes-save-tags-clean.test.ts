import { describe, expect, test } from "vitest";
import { saveLanes } from "../src/api/lanes.ts";

describe("ui-lanes-save-tags-clean", () => {
  test("ui-lanes-save-tags-clean", () => {
    let sent = "";
    globalThis.fetch = (async (_url: string, init: { body: string }) => { sent = init.body; return new Response("{}", { status: 200 }); }) as never;
    await saveLanes([], [], { tags: [" chess ", "", "chess", "yoga"] });
    expect(JSON.parse(sent).tags).toEqual(["chess", "yoga"]);
  });
});
