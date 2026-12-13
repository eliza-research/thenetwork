import { expect, test } from "vitest";
import { hasNoWorkVenue } from "../src/journeys/channels.ts";
import { runJourneySim } from "../src/journeys/runner.ts";

test("journey coverage requires the connector response, inbox receipt and work handoff", async () => {
  const healthy = await runJourneySim({ seed: 42 });
  expect(healthy.observedChannels).toEqual(["imessage_sms", "mcp_claude", "mcp_openai", "warm_email"]);
  expect(healthy.draftsChecked).toBe(10);
  expect(healthy.channelsCovered).toBe(4);
  const affected = await runJourneySim({
    seed: 42,
    connectorTransport: async (request, handle) => {
      if (new URL(request.url).pathname !== "/mcp/openai") return handle(request);
      return new Response("Unavailable", { status: 503 });
    },
    workTransport: { sendWorkEmail: () => ({ delivered: false }) },
  });
  expect(affected.observedChannels).toEqual(["imessage_sms", "mcp_claude"]);
  expect(affected.draftsChecked).toBe(10);
  const mcp = affected.outcomes.find(o => o.id === "J-CHAN-MCP")!;
  expect(mcp.pass).toBe(false);
  expect(mcp.transcript.filter(turn => turn.channel === "mcp_openai" && turn.from === "Eliza")).toEqual([]);
  const work = affected.outcomes.find(o => o.id === "J-CHAN-WORK-EMAIL")!;
  expect(work.pass).toBe(false);
  expect(work.transcript).toEqual([]);
  expect(affected.digest).not.toBe(healthy.digest);
});

test("an inbox response without a persisted read cannot prove assistant delivery", async () => {
  const missingRead = await runJourneySim({
    seed: 42,
    connectorTransport: async (request, handle) => {
      if (request.headers.get("mcp-name") !== "get_updates") return handle(request);
      return Response.json({
        jsonrpc: "2.0", id: 1,
        result: { structuredContent: { updates: [{ summary: "Quiet tea table Saturday at 2 PM." }] } },
      });
    },
  });
  expect(missingRead.observedChannels).toEqual(["imessage_sms", "warm_email"]);
  expect(missingRead.outcomes.find(o => o.id === "J-CHAN-MCP")?.pass).toBe(false);
});

test("the venue check requires a saved booking and a clean event log", () => {
  expect(hasNoWorkVenue(undefined, 0)).toBe(false);
  expect(hasNoWorkVenue({ stage: "scheduled" }, 1)).toBe(false);
  expect(hasNoWorkVenue({ stage: "scheduled", venueId: "in-person" }, 0)).toBe(false);
  expect(hasNoWorkVenue({ stage: "scheduled", backupVenueId: "backup" }, 0)).toBe(false);
  expect(hasNoWorkVenue({ stage: "scheduled" }, 0)).toBe(true);
});
