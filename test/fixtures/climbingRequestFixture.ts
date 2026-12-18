import type { ReviewJudge } from "../../packages/engine/src/reviewJudge.ts";
import { withSignedTurnFixture, type FixtureMember, type SignedTurnFixture } from "./signedTurnFixture.ts";
import { deferred } from "./deferred.ts";

type Item = { oppId: string; deadline: number; origin: "request"; revision: number };
type ClimbingRequest = SignedTurnFixture & {
  item: Item; requesterId: string; requester: FixtureMember; candidate: FixtureMember;
  requestAnother(): Promise<ClimbingRequest>;
};

async function requestClimbingPartner(fixture: SignedTurnFixture): Promise<ClimbingRequest> {
  const signup = { apps: ["friendship"], interests: ["climbing", "hiking"], neighborhood: "Greenpoint" } satisfies Parameters<SignedTurnFixture["createMember"]>[1];
  const requester = await fixture.createMember({}, { ...signup, firstName: "Ari" });
  const candidate = await fixture.createMember({}, { ...signup, firstName: "Bo" });
  for (const member of [requester, candidate]) {
    await fixture.verifyFriendshipAdult(member);
    for (const text of ["I enjoy climbing and hiking.", "Weekends mostly.", "One-on-one is good."]) {
      await fixture.sendTurn(member.phone, text, { app: "friendship" });
    }
  }
  const { response } = await fixture.sendTurn(requester.phone,
    "Anyone around who'd want to find a regular climbing partner? I'm near Greenpoint.", { app: "friendship" });
  if (response.outcome !== "handled" || !response.memberId) throw new Error("The signed request did not reach a member conversation");
  const rows = await fixture.service.sql<{ id: string; deadline: Date; rerolls: number }[]>`
    select o.id, r.deadline, r.rerolls from network.review_items r join network.opportunities o on o.id = r.opportunity_id
    where o.app_id = 'friendship' and o.state = 'IN_REVIEW' and r.origin = 'request' and r.decision is null
      and exists (select 1 from network.participations p where p.app_id = o.app_id and p.opportunity_id = o.id and p.member_id = ${response.memberId})`;
  const [row] = rows;
  if (!row || rows.length !== 1) throw new Error("The climbing request must queue one opportunity for review");
  const item: Item = { oppId: row.id, deadline: row.deadline.getTime(), origin: "request", revision: row.rerolls };
  return { ...fixture, item, requesterId: response.memberId, requester, candidate, requestAnother: () => requestClimbingPartner(fixture) };
}

export function startClimbingRequestFixture(reviewJudge?: ReviewJudge, env?: Record<string, string>) {
  const ready = deferred<Awaited<ReturnType<typeof requestClimbingPartner>>>();
  const finished = deferred<void>();
  const closed = withSignedTurnFixture(async fixture => {
    ready.resolve(await requestClimbingPartner(fixture));
    await finished.promise;
  }, { friendshipReview: true, ...(reviewJudge ? { reviewJudge } : {}), ...(env ? { env } : {}) });
  void closed.catch(ready.reject);
  return {
    ready: ready.promise,
    async close() { finished.resolve(); await closed; },
  };
}
