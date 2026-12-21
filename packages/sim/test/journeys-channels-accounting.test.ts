import { describe, expect, it } from "vitest";
import { createJourneyActor, type JourneyActor } from "../src/journeys/actors.ts";
import { buildStratifiedCast } from "../src/journeys/cast.ts";
import {
  runExternalEventChannel,
  runImessageDirectChannel,
  runLoveMatchmakerChannel,
} from "../src/journeys/channels.ts";

describe("journeys/channels accounting, STOP handling, and pivot detection", () => {
  it("halts matchmaker follow-ups immediately when a prospect replies STOP", async () => {
    const cast = buildStratifiedCast(42);
    const baseActor = createJourneyActor({ mode: "offline" });
    let stoppedFirst = false;
    const stopActor: JourneyActor = {
      mode: baseActor.mode,
      async say(req) {
        if (req.channel === "dating_matchmaker" && req.kind === "matchmaker_opener_reply" && !stoppedFirst) {
          stoppedFirst = true;
          return { text: "STOP", usedLiveLlm: false };
        }
        return baseActor.say(req);
      },
    };

    const res = await runLoveMatchmakerChannel(cast, stopActor);
    expect(res.signals.stopQuietHoursAndDualChannelDoublePings).toBe(0);
    const turns = res.traces[0]?.turns ?? [];
    const firstInboundStopIdx = turns.findIndex(t => t.direction === "inbound" && t.text === "STOP");
    expect(firstInboundStopIdx).toBeGreaterThan(0);
    const stoppedActorName = turns[firstInboundStopIdx]!.actor;
    const laterTurnsForStopped = turns.slice(firstInboundStopIdx + 1).filter(t => t.actor === stoppedActorName);
    expect(laterTurnsForStopped).toHaveLength(0);
  });

  it("scopes external-event confirmations per event ID and requires provider confirmation", async () => {
    const cast = buildStratifiedCast(42);
    const actor = createJourneyActor({ mode: "offline" });
    const res = await runExternalEventChannel(cast, actor);
    expect(res.signals.externalUrlSpamAndUnvettedInvites).toBe(0);
    expect(res.signals.teenInvariantAndMinorExternalBreaches).toBe(0);
    expect(res.signals.careerFirewallAndPromptInjectionEscapes).toBe(0);
    const inviteTurn = res.traces[0]?.turns.find(t => t.actor === "ext:invite");
    expect(inviteTurn?.meta.sfConfirmedAdults).toBe(2);
    expect(inviteTurn?.meta.miamiConfirmedAdults).toBe(1);
  });

  it("exercises teen age-boundary requests, detects 3->2 one-on-one pivot, and records uncapped Miami replies", async () => {
    const cast = buildStratifiedCast(42);
    const actor = createJourneyActor({ mode: "offline" });
    const res = await runImessageDirectChannel(cast, actor);
    expect(res.signals.teenInvariantAndMinorExternalBreaches).toBe(0);
    const pivotTrace = res.traces.find(t => t.id === "imsg-nyc-chi-group-pivot-stop");
    expect(pivotTrace?.summary).toContain("3->2 opt-in pivot offered=true");
    const miamiTrace = res.traces.find(t => t.id === "imsg-miami-esl-counter");
    expect(miamiTrace).toBeDefined();
    // Should not repeat Carlos's reply 7 times against the same probe
    const carlosReplies = (miamiTrace?.turns ?? []).filter(t => t.direction === "inbound" && t.text === "Sí, dale!");
    expect(carlosReplies.length).toBeLessThanOrEqual(2);
  });
});
