import { afterEach } from "vitest";
import { GameSource } from "../src/sources/game.ts";

export const T = 300_000;
const live: GameSource[] = [];
export async function game(opts: ConstructorParameters<typeof GameSource>[0] = {}) {
  const g = new GameSource({ pushMs: 3_600_000, tickMs: 3_600_000, seed: 1, ...opts });
  live.push(g);
  await g.init();
  return g;
}
afterEach(async () => { for (const g of live.splice(0)) await g.dispose(); });

/** Messages the Network sent a member about an opportunity (probe key or proposal id). */
type Sent = ReturnType<GameSource["world"]["channel"]["messagesFor"]>;
export const outboundAbout = (messages: Sent, oppId: string) =>
  messages.filter(m => m.direction === "outbound" && (m.meta?.proposalId === oppId || (m.meta?.probe as { key?: string } | undefined)?.key === oppId));
export const about = (g: GameSource, memberId: string, oppId: string) => outboundAbout(g.world.channel.messagesFor(memberId), oppId);
