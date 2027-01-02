import { describe, expect, test } from "vitest";
import { SimClock, type MatchmakerPersona, type MemberId } from "@thenetwork/core";
import {
  UpworkTwinAdapter,
  YCombinatorTwinAdapter,
  type ExternalAdapterContext,
  type SparseMemberSourcingRequest,
} from "../service/external-matchmaker-runner.ts";

const request: SparseMemberSourcingRequest = {
  ticketId: "tkt-token-trim",
  appId: "career",
  city: "nyc",
  memberId: "m-token-trim" as MemberId,
  memberAge: 31,
  channels: ["upwork"],
};

const persona: MatchmakerPersona = {
  id: "mm-nyc-f",
  city: "nyc",
  gender: "female",
  firstName: "Alex",
  tz: "America/New_York",
  hubs: [],
  verticals: ["love"],
  humanOperated: false,
  operatorMode: "autonomous_ai",
  bioDisclosure: "AI matchmaker",
  status: "active",
  dailyOutboundCap: 10,
  dailyOutboundCount: 0,
  rollingChatsCount: 0,
  rollingUnmatchesCount: 0,
};

function ctx(
  env: Record<string, string | undefined>,
  authorizations: (string | undefined)[],
): ExternalAdapterContext {
  return {
    clock: new SimClock(Date.UTC(2026, 11, 6, 16, 0, 0)),
    env,
    persona,
    fetchImpl: async (_input, init) => {
      const headers = init?.headers as Record<string, string> | undefined;
      authorizations.push(headers?.authorization);
      return new Response(JSON.stringify({ jobs: [], cofounders: [] }), {
        headers: { "content-type": "application/json" },
      });
    },
  };
}

describe("external matchmaker adapter token whitespace", () => {
  test("sends padded Upwork and YC tokens trimmed", async () => {
    const authorizations: (string | undefined)[] = [];
    await new UpworkTwinAdapter().scout(
      request,
      ctx({ UPWORK_API_TOKEN: "  upwork-token\n" }, authorizations),
    );
    await new YCombinatorTwinAdapter().scout(
      request,
      ctx({ YC_API_TOKEN: "  yc-token\n" }, authorizations),
    );
    expect(authorizations).toEqual(["Bearer upwork-token", "Bearer yc-token"]);
  });

  test("sends no Authorization header for whitespace-only tokens", async () => {
    const authorizations: (string | undefined)[] = [];
    await new UpworkTwinAdapter().scout(
      request,
      ctx({ UPWORK_API_TOKEN: "  \n" }, authorizations),
    );
    await new YCombinatorTwinAdapter().scout(
      request,
      ctx({ YC_API_TOKEN: "  \n" }, authorizations),
    );
    expect(authorizations).toEqual([undefined, undefined]);
  });
});
