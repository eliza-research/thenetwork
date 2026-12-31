import { threadUpdateCommand, threadUpdatePageSize } from "@thenetwork/core/rules/notificationAcknowledgement";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { composeThreadText } from "@thenetwork/notify/compose";
import type { NotifyStore } from "@thenetwork/notify/store";
import type { InboxItem } from "@thenetwork/notify/types";

const EMPTY_INBOX = "You have no new updates from The Network.";
const MAX_SUMMARY_CHARS = 500;

export function threadUpdateRequested(text: string): boolean {
  return text.trim().toLowerCase() === threadUpdateCommand;
}

/** A delivered thread preview already showed its first summaries. Links and unaccepted sends showed none. */
export async function unpreviewedThreadUpdates(tx: SQL, store: NotifyStore, e164: string, personId: string, items: InboxItem[]): Promise<InboxItem[]> {
  const deliveryIds = [...new Set(items.flatMap(item => item.deliveryId?.startsWith("ntf_") ? [item.deliveryId] : []))];
  if (!deliveryIds.length) return items;
  const receipts = await tx<{ body: string; item_ids: string[] }[]>`select outbound.body,
      array(select 'inb_' || item.id from unnest(delivery.item_ids) with ordinality as item(id,rank) order by item.rank) as item_ids
    from platform.outbound outbound join notify.deliveries delivery on delivery.delivery_id=outbound.id
    where outbound.id in ${tx(deliveryIds)} and outbound.to_address=${e164} and outbound.sent_at is not null and outbound.body is not null
      and outbound.status in ('accepted','sent','delivered','read') and delivery.person_id=${personId}
      and delivery.target in ('imessage','sms')`;
  if (!receipts.length) return items;
  const originals = await store.getItems([...new Set(receipts.flatMap(receipt => receipt.item_ids))]);
  const byId = new Map(originals.filter(item => item.personId === personId).map(item => [item.id, item]));
  const previewed = new Set<string>();
  for (const receipt of receipts) {
    const original = receipt.item_ids.map(id => byId.get(id));
    if (!original.length || !original.every(item => item !== undefined)) continue;
    if (receipt.body !== composeThreadText(original)) continue;
    for (const item of original.slice(0, threadUpdatePageSize)) previewed.add(item.id);
  }
  return items.filter(item => !previewed.has(item.id));
}

export function threadUpdateBody(items: readonly InboxItem[], remaining: number): string {
  // Remaining is a count of whole updates: a fractional or non-finite value
  // must not print as "+1.5 more" / "+Infinity more".
  const more = Number.isFinite(remaining) && remaining > 0 ? Math.floor(remaining) : 0;
  if (!items.length && !more) return EMPTY_INBOX;
  const lines = items.map(item => {
    const summary = item.summary.replace(/\s+/g, " ").trim();
    // Do not split a surrogate pair at the cap.
    const end = summary.length > MAX_SUMMARY_CHARS
      && summary.charCodeAt(MAX_SUMMARY_CHARS - 1) >= 0xd800 && summary.charCodeAt(MAX_SUMMARY_CHARS - 1) <= 0xdbff
      ? MAX_SUMMARY_CHARS - 1 : MAX_SUMMARY_CHARS;
    return summary.slice(0, end);
  });
  if (more > 0) lines.push(`+${more} more. Reply "${threadUpdateCommand}" to see them.`);
  return lines.join("\n");
}

/** Keep the exact selected inbox ids with the collected reply so a replay can recheck its scope. */
export function threadUpdateReplyId(turnHash: string, items: readonly InboxItem[], remaining: number): string {
  return `thread-updates:${turnHash}:${remaining}:${items.map(item => item.id).join(",")}`;
}

export function threadUpdateReceipt(replyId: string, turnHash: string): { ids: string[]; remaining: number } | undefined {
  const prefix = `thread-updates:${turnHash}:`;
  if (!replyId.startsWith(prefix)) return;
  const match = /^(0|[1-9]\d*):((?:inb_\d+(?:,inb_\d+)*)?)$/.exec(replyId.slice(prefix.length));
  if (!match) return;
  const remaining = Number(match[1]);
  const ids = match[2] ? match[2].split(",") : [];
  if (!Number.isSafeInteger(remaining) || ids.length > threadUpdatePageSize || new Set(ids).size !== ids.length) return;
  return { ids, remaining };
}
