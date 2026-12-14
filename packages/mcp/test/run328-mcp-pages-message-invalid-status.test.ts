import { describe, expect, test } from "vitest";
import { messagePage } from "../src/pages.ts";

describe("mcp-pages-message-invalid-status", () => {
  test("mcp-pages-message-invalid-status", () => {
    const app = { id: "ntwrk", domain: "ntwrk.party" } as never; expect(messagePage(app, "Please try again", "Go back.", 204).status).toBe(400); expect(messagePage(app, "Please try again", "Go back.", 999).status).toBe(400); expect(messagePage(app, "Please try again", "Go back.", 205).status).toBe(400); expect(messagePage(app, "Please try again", "Go back.", 304).status).toBe(400);
    const app2 = { id: "ntwrk", domain: "ntwrk.party" } as never; expect(messagePage(app2, "Please try again", "Go back.", 410).status).toBe(410);
  });
});
