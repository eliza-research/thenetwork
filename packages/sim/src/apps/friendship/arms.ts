// Current Friendship pack, baselines, and ablations for options the planner still exposes.
import { BASELINES } from "./baselines.ts";
import { friendshipPackMatcher, friendshipTeenMatcher } from "./packMatcher.ts";
import type { FriendshipMatcher, FriendshipWorld } from "./world.ts";

export type FriendshipArm = FriendshipMatcher | ((w: FriendshipWorld) => FriendshipMatcher);

/** The arms by name; `pack` takes an optional JSON override of the pack's knobs. */
export function friendshipArms(packOverride: Record<string, unknown> = {}): Record<string, FriendshipArm> {
  return {
    pack: friendshipPackMatcher(packOverride),
    "pack-teen": friendshipTeenMatcher(friendshipPackMatcher(packOverride)),
    random: BASELINES.random, greedy: BASELINES.greedy, oracle: BASELINES.oracle,
    "pack-no-crews": friendshipPackMatcher({ name: "pack-no-crews", policy: { crews: false } }),
    "pack-no-repeat": friendshipPackMatcher({ name: "pack-no-repeat", policy: { crews: false, repeat: false } }),
    "pack-no-universal": friendshipPackMatcher({ name: "pack-no-universal", policy: { universal: false } }),
    "pack-no-partner": friendshipPackMatcher({ name: "pack-no-partner", policy: { partnerIntros: 0 } }),
    "pack-spread": friendshipPackMatcher({ name: "pack-spread", policy: { spreadNew: true } }),
    "pack-options3": friendshipPackMatcher({ name: "pack-options3", policy: { tableOptions: 3, split: true } }),
  };
}

export const ARMS: Record<string, FriendshipArm> = friendshipArms();
