import { publicAppId } from "../../core/src/types.ts";
import type { Event, ProfileApp, ProfileMemberships, ProfileShown } from "../../core/src/generated/savedProfileJourney.ts";
import { APPS } from "../../platform/src/apps.ts";
import { withSignedTurnFixture, type FixtureApp, type FixtureMember } from "./signedTurnFixture.ts";
import { serveJourney } from "./serveJourney.ts";

type ProfileMember = FixtureMember & { output: ProfileShown[] };
const appId = (app: ProfileApp): FixtureApp => app === "Love" ? "love" : "friendship";

await withSignedTurnFixture(async ({ service, createMember, sendTurn }) => {
  const members = new Map<string, ProfileMember>();
  const markers = new Map<string, { personId: string; app: FixtureApp }>();
  let sequence = 0;

  async function memberFor(key: string): Promise<ProfileMember> {
    const current = members.get(key);
    if (current) return current;
    const id = ++sequence;
    const love = `Love garden journal reference ${id}.`;
    const friendship = `Friendship bicycle notes reference ${id}.`;
    const member = { ...await createMember({ love, friendship }), output: [] };
    markers.set(love, { personId: member.personId, app: "love" });
    markers.set(friendship, { personId: member.personId, app: "friendship" });
    members.set(key, member);
    return member;
  }

  const memberships = (member: ProfileMember) => Promise.all([
    service.accounts.store.getMembership(member.personId, "love"),
    service.accounts.store.getMembership(member.personId, "friendship"),
  ]);
  const joined = (membership: Awaited<ReturnType<typeof memberships>>[number]) =>
    !!membership && membership.state !== "removed";

  await serveJourney<Event>({
    reset: () => { members.clear(); return null; },
    async dispatch(key, event) {
      const member = await memberFor(key);
      const target = appId(event.app);
      const before = await memberships(member);
      member.output = [];
      if (event.type === "leaveProfileApp") {
        const other = target === "love" ? "friendship" : "love";
        const otherMayText = await service.accounts.optedIn(other, member.phone);
        const { response } = await sendTurn(member.phone,
          target === "love" ? "leave slop date" : "unsubscribe from friends dot help");
        if (joined(before[target === "love" ? 0 : 1]) && (response.outcome !== "handled"
          || response.consent?.state !== "opted_out"
          || response.consent.scope !== "app"
          || response.consent.app !== publicAppId(target))) throw new Error("A member's leave did not return an app opt-out");
        if (await service.accounts.optedIn(target, member.phone)
          || await service.accounts.optedIn(other, member.phone) !== otherMayText)
          throw new Error("A member's leave did not preserve app consent scope");
        return "accepted";
      }
      const subject = event.kind === "ReadSomeoneElse" ? "Jordan's" : "my";
      const forced = event.kind === "ReadOnOtherLine" ? target === "love" ? "friendship" : "love" : undefined;
      const { response } = await sendTurn(member.phone, `Show ${subject} ${APPS[target].name} profile`, { app: forced });
      if (response.outcome !== "handled" || response.delivery !== "collected")
        throw new Error("A saved profile read did not take the collected reply path");
      const after = await memberships(member);
      if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("A saved profile read changed a membership");
      const text = response.replies.join("\n");
      for (const [marker, entry] of markers) {
        if (!text.includes(marker)) continue;
        if (entry.personId !== member.personId) throw new Error("Read revealed a different person's saved fields");
        member.output.push(entry.app === "love" ? "LoveProfile" : "FriendshipProfile");
      }
      if (/^Here's your .+ profile(?:\s+\(summary\))?:/m.test(text) && !member.output.length)
        throw new Error("A profile reply did not contain the person's saved fixture fields");
      return "accepted";
    },
    async observe(key): Promise<ProfileMemberships> {
      const [love, friendship] = await memberships(await memberFor(key));
      return { inLove: joined(love), inFriendship: joined(friendship) };
    },
    async observeOutput(key) { return (await memberFor(key)).output; },
  });
});
