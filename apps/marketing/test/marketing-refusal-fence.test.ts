import { describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import type { LLM } from "../../../packages/core/src/llm.ts";
import { AgentLifecycleManager } from "../src/agent-lifecycle.ts";
import { matchSocialObjection, renderSocialPlaybookReply } from "../src/constants.ts";
import { MemoryMarketingStore } from "../src/store.ts";

describe("marketing refusal fence", () => {
  test("a refusal reply stops the agent turn and persists suppression", async () => {
    const clock = new SimClock(Date.parse("2026-11-27T19:00:00.000Z"));
    const store = new MemoryMarketingStore({ clock });
    const campaign = await store.createCampaign({
      slug: "refusal-fence",
      name: "Refusal Fence",
      city: "nyc",
      appId: "slop",
      status: "active",
    });

    let calls = 0;
    const llmClient: LLM = {
      chat(): Promise<string> {
        calls += 1;
        return Promise.resolve("Hi — I'm Chadwick, an AI wingman for Slop. Reply STOP anytime.");
      },
    };
    const manager = new AgentLifecycleManager({
      store,
      clock,
      env: {},
      dryRun: false,
      llmClient,
    });
    const [chadwick] = await manager.ensureCanonicalRoster();
    await store.updateAgent(chadwick.id, { provider: "surplus", authMode: "api" });

    const baseline = await manager.dispatchTurn(chadwick.id, "Follow up on our chat", {
      campaignId: campaign.id,
      channel: "linkedin",
      targetContact: {
        id: "refusal-baseline-stop",
        displayLabel: "BaselineStop",
        city: "nyc",
        lastMessageText: "STOP",
      },
    });
    expect(baseline.ok).toBe(false);
    expect(baseline.blockedReason).toBe("target_stopped");
    expect(baseline.inputTokens).toBe(0);
    expect(calls).toBe(0);
    expect((await store.getHuman("refusal-baseline-stop"))?.stopped).toBe(true);

    const refusals = [
      "Not interested.",
      "No thanks.",
      "No, thank you.",
      "No, thanks.",
      "We're not a fit, sorry.",
      "Wrong person, I left this venue.",
      "No thanks, who gave you my number?",
      "Not interested, what is this?",
    ];
    for (const [index, lastMessageText] of refusals.entries()) {
      const id = `refusal-stop-${index}`;
      const turn = await manager.dispatchTurn(chadwick.id, "Follow up on our chat", {
        campaignId: campaign.id,
        channel: "linkedin",
        targetContact: { id, displayLabel: `Refusal${index}`, city: "nyc", lastMessageText },
      });
      expect(turn.ok, lastMessageText).toBe(false);
      expect(turn.blockedReason, lastMessageText).toBe("target_stopped");
      expect(turn.inputTokens, lastMessageText).toBe(0);
      expect(calls, lastMessageText).toBe(0);
      expect((await store.getHuman(id))?.stopped, lastMessageText).toBe(true);
      expect(matchSocialObjection(lastMessageText), lastMessageText).toBe("opt_out_stop");
      const rendered = renderSocialPlaybookReply("chadwick", "linkedin", lastMessageText);
      expect(rendered.shouldSuppress, lastMessageText).toBe(true);
    }

    const nonRefusals = [
      "Am I the wrong person to ask?",
      "Am I the wrong person, or should I ask someone else?",
      "No thanks needed, I'd love to join",
      "No, thanks needed, I'd love to join",
      "I'm not interested in dating, but friends yes",
      "No problem!",
    ];
    for (const [index, lastMessageText] of nonRefusals.entries()) {
      const before = calls;
      const turn = await manager.dispatchTurn(chadwick.id, "Draft a brief follow-up reply.", {
        campaignId: campaign.id,
        channel: "linkedin",
        targetContact: {
          id: `refusal-open-${index}`,
          displayLabel: `Open${index}`,
          city: "nyc",
          lastMessageText,
        },
      });
      expect(turn.ok, lastMessageText).toBe(true);
      expect(calls, lastMessageText).toBe(before + 1);
      expect(matchSocialObjection(lastMessageText), lastMessageText).not.toBe("opt_out_stop");
    }
  });
});
