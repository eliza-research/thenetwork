import { CITY_TZ } from "@thenetwork/core";
import { CapitalLedger, type CapitalEvent, type EarnCategory } from "../../capital/src/index.ts";
import {
  contributionEventReplayPriority, contributionHistoryAllowed, contributionHistoryEntryVisible, contributionHistoryPageSize,
} from "../../core/src/generated/contributionHistory.ts";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import type { AppId } from "../../platform/src/apps.ts";
import type { Accounts } from "../../platform/src/accounts.ts";
import { memberCommandOwner, type MemberCommandOwner } from "./member-command.ts";

const descriptions: Record<EarnCategory, string> = {
  vouch: "Vouched for someone who became active",
  attendance: "Attended a plan",
  feedback: "Gave feedback after a plan",
  help: "Helped a member who confirmed it was useful",
  organizing: "Organized a public plan",
  needs_answered: "Answered a Network need",
  review: "Helped review for the Network",
};

export function contributionHistoryRequest(text: string): number | undefined {
  const request = /^(?:(?:show|list)(?: me)? my contribution history(?: page ([1-9]\d{0,5}))?|what have i contributed)[.!?]?$/i.exec(text.trim());
  if (request) return Number(request[1] ?? 1);
}

export interface CapitalChanges {
  cursor: { version: string; seq: string; latest?: { t: number; priority: number } };
  rebuild: boolean;
  rows: { id: string; event: CapitalEvent | string }[];
}

export async function readCapitalChanges(tx: SQL, app: AppId, { seq, version, latest }: CapitalChanges["cursor"]): Promise<CapitalChanges> {
  const rows = await tx<{ version: string; seq: string | null; id: string | null; t: Date; type: string; event: CapitalEvent | string }[]>`
    select v.version::text, e.seq::text, e.id, e.t, e.type, e.event
    from (select coalesce((select version from network.capital_erasure_versions where app_id=${app}), 0) as version) v
    left join network.capital_events e on e.app_id=${app}
      and e.seq > case when v.version=${version}::bigint then ${seq}::bigint else 0 end
    order by e.seq`;
  const next = rows[0]!.version;
  const reset = next !== version;
  const last = rows.at(-1)?.seq ?? (reset ? "0" : seq);
  const previous = reset ? undefined : latest;
  let through = previous;
  const ordered: (CapitalChanges["rows"][number] & { t: number; priority: number })[] = [];
  for (const row of rows) {
    if (row.id === null) continue;
    const t = row.t.getTime();
    const priority = contributionEventReplayPriority(row.type);
    if (previous && (t < previous.t || (previous.t === t && priority < previous.priority))) {
      return readCapitalChanges(tx, app, { seq: "0", version: next });
    }
    if (!through || through.t < t || (through.t === t && priority > through.priority)) through = { t, priority };
    ordered.push({ id: row.id, event: row.event, t, priority });
  }
  ordered.sort((a, b) => a.t - b.t || a.priority - b.priority);
  return {
    cursor: { version: next, seq: last, latest: through },
    rebuild: reset || seq === "0",
    rows: ordered,
  };
}

function compareEvidence(a: CapitalEvent, b: CapitalEvent) {
  return a.t - b.t || contributionEventReplayPriority(a.type) - contributionEventReplayPriority(b.type);
}

export class ContributionHistory {
  private index?: { ledger: CapitalLedger; cursor: CapitalChanges["cursor"]; last?: CapitalEvent };

  constructor(readonly app: AppId) {}

  discard() {
    this.index = undefined;
  }

  private async read(tx: SQL): Promise<CapitalLedger> {
    const previous = this.index;
    const { cursor, rows, rebuild } = await readCapitalChanges(tx, this.app, previous?.cursor ?? { version: "0", seq: "0" });
    if (previous !== this.index) return this.read(tx);
    const reuse = rebuild ? undefined : previous;
    if (reuse && !rows.length) return reuse.ledger;
    const events = rows.map(({ id, event }) => {
      const decoded: CapitalEvent = typeof event === "string" ? JSON.parse(event) : event;
      if (decoded?.id !== id) throw new Error("Invalid contribution record");
      return decoded;
    }).sort(compareEvidence);
    this.discard();
    if (reuse?.last && events[0] && compareEvidence(events[0], reuse.last) < 0) return this.read(tx);
    const ledger = reuse?.ledger ?? new CapitalLedger();
    for (const event of events) ledger.record(event);
    this.index = { ledger, cursor, last: events.at(-1) };
    return ledger;
  }

  async reply(
    tx: SQL, accounts: Pick<Accounts, "activeMembership" | "lowestAge">, owner: MemberCommandOwner, page: number,
  ): Promise<string | undefined> {
    if (owner.app.id !== this.app) return;
    const binding = await memberCommandOwner(tx, accounts, owner);
    if (!binding?.member) return;
    const age = await accounts.lowestAge(owner.e164, binding.person);
    if (!contributionHistoryAllowed(true, age ?? 0)) return;
    const entries = (await this.read(tx)).entriesFor({ member: owner.memberId }, owner.memberId);
    const reversed = new Set(entries.flatMap(entry => entry.provenance.reverses ? [entry.provenance.reverses] : []));
    const visible = entries.filter(entry => contributionHistoryEntryVisible(entry.sign === 1, reversed.has(entry.id))).reverse();
    const title = `Your contributions in ${owner.app.name}`;
    if (!visible.length) return `${title}\nNo confirmed contributions yet.`;

    const pages = Math.ceil(visible.length / contributionHistoryPageSize);
    if (page > pages) return `${title}\nPage ${page} is unavailable. You can ask for page 1 through ${pages}.`;
    const date = new Intl.DateTimeFormat("en-US", { timeZone: CITY_TZ[binding.member.home_city], dateStyle: "medium" });
    const start = (page - 1) * contributionHistoryPageSize;
    const items = visible.slice(start, start + contributionHistoryPageSize).map(entry =>
      `• ${date.format(entry.t)}: ${descriptions[entry.category as EarnCategory]}`);
    if (page < pages) items.push(`Send "Show my contribution history page ${page + 1}" for more.`);
    return [`${title} (${page} of ${pages})`, ...items].join("\n");
  }
}
