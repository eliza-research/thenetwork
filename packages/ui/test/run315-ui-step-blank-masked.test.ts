import { describe, expect, test } from "vitest";
import { readStepSession } from "../src/api/stepPages.ts";

describe("ui-step-blank-masked", () => {
  test("ui-step-blank-masked", () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ phoneMasked: "  " }), { status: 200 }));
    expect(await readStepSession()).toBe("SessionUnreadable");
  });
});
