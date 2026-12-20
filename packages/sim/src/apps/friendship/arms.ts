// Current Friendship pack, baselines, and ablations for options the planner still exposes.
import { BASELINES } from "./baselines.ts";
import { friendshipPackMatcher, friendshipTeenMatcher } from "./packMatcher.ts";
import type { FriendshipMatcher, FriendshipWorld } from "./world.ts";

export type FriendshipArm = FriendshipMatcher | ((w: FriendshipWorld) => FriendshipMatcher);

/** The arms by name; `pack` takes an optional JSON override of the pack's knobs. */
export function friendshipArms(packOverride: Record<string, unknown> = {}): Record<string, FriendshipArm> {
  // An ablation changes one knob of the pack under test: the override's other knobs
  // (policy and pcfg) carry into every ablation, or the comparison confounds the
  // ablated knob with every overridden one.
  const base = packOverride as { policy?: Record<string, unknown>; pcfg?: Record<string, unknown> };
  const ablation = (name: string, policy: Record<string, unknown>): FriendshipMatcher =>
    friendshipPackMatcher({
      ...(base.pcfg ? { pcfg: base.pcfg } : {}),
      name,
      policy: { ...(base.policy ?? {}), ...policy },
    } as Parameters<typeof friendshipPackMatcher>[0]);
  return {
    pack: friendshipPackMatcher(packOverride),
    "pack-teen": friendshipTeenMatcher(friendshipPackMatcher(packOverride)),
    random: BASELINES.random, greedy: BASELINES.greedy, oracle: BASELINES.oracle,
    "pack-no-crews": ablation("pack-no-crews", { crews: false }),
    "pack-no-repeat": ablation("pack-no-repeat", { crews: false, repeat: false }),
    "pack-no-universal": ablation("pack-no-universal", { universal: false }),
    "pack-no-partner": ablation("pack-no-partner", { partnerIntros: 0 }),
    "pack-spread": ablation("pack-spread", { spreadNew: true }),
    "pack-options3": ablation("pack-options3", { tableOptions: 3, split: true }),
  };
}

export const ARMS: Record<string, FriendshipArm> = friendshipArms();
