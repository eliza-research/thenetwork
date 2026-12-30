import { describe, expect, test } from "vitest";
import { TAG_BY_ID } from "../../core/src/tags/ontology.ts";
import type { Membership } from "@thenetwork/platform/store";
import type { NetworkRuntime } from "../service/runtime.ts";
import {
  collectSharedBaseProfile,
  propagateSharedUpdateToEnabledLanes,
  type UnifiedProfileDeps,
} from "../service/unified-profile.ts";

describe("unified-profile hardening", () => {
  test("collectSharedBaseProfile skips lane-private availability/boundary facets and case-variant lane prefixes", async () => {
    const loveMembership = {
      personId: "p1",
      app: "love",
      memberId: "m-love",
      state: "active",
      firstName: "Alex",
      profile: { homeCity: "nyc" },
    } as unknown as Membership;

    const fakeRuntime = {
      scoped: async <T>(fn: (tx: unknown) => Promise<T>) => {
        const tx = async (strings: TemplateStringsArray) => {
          const q = strings.join("?").trim().replace(/\s+/g, " ");
          if (q.startsWith("select prefs, home_area")) return [{ prefs: null, home_area: null }];
          if (q.startsWith("select tags from network.facets")) {
            return [{ tags: ["love:exclusive"] }, { tags: ["no_smoking"] }];
          }
          if (q.startsWith("select value, tags from network.facets")) {
            return [{ value: "Friday date nights", tags: ["dating:availability"] }];
          }
          if (q.startsWith("select value, tags, privacy_scope from network.facets")) {
            return [
              { value: "Candlelight dinners", tags: ["LOVE:dating"], privacy_scope: "matchable" },
              { value: "Bouldering", tags: ["climbing"], privacy_scope: "matchable" },
            ];
          }
          return [];
        };
        return fn(tx);
      },
    } as unknown as NetworkRuntime;

    const deps: UnifiedProfileDeps = {
      people: {
        memberships: async () => [loveMembership],
        getMembership: async () => loveMembership,
        putMembership: async () => {},
      },
      runtimeOfMember: async () => fakeRuntime,
      runtimeFor: () => fakeRuntime,
      now: () => Date.UTC(2026, 11, 22, 2, 0, 0),
    };

    const shared = await collectSharedBaseProfile(deps, "p1");
    expect(shared.availability).toBeUndefined();
    expect(shared.redLines).toEqual(["no_smoking"]);
    expect(shared.interests.map(i => i.value)).toEqual(["Bouldering"]);
  });

  test("propagateSharedUpdateToEnabledLanes blocks sensitive tag removal, validates quietHours, and normalizes redLines", async () => {
    const sensitiveTag = [...TAG_BY_ID.values()].find(t => t.sensitive)?.id;
    expect(sensitiveTag).toBeDefined();

    const savedProfiles: Array<Record<string, unknown>> = [];
    const executedSql: string[] = [];

    const loveMembership = {
      personId: "p1",
      app: "love",
      memberId: "m_love_1",
      state: "active",
      firstName: "Alex",
      profile: { redLines: [" Smoking ", "SMOKING"] },
    } as unknown as Membership;

    const fakeRuntime = {
      scoped: async <T>(fn: (tx: unknown) => Promise<T>) => {
        const tx = Object.assign(
          async (strings: TemplateStringsArray) => {
            const q = strings.join("?").trim().replace(/\s+/g, " ");
            executedSql.push(q);
            return [];
          },
          { array: (x: unknown[]) => x },
        );
        return fn(tx);
      },
    } as unknown as NetworkRuntime;

    const deps: UnifiedProfileDeps = {
      people: {
        memberships: async () => [loveMembership],
        getMembership: async () => loveMembership,
        putMembership: async (m) => {
          savedProfiles.push(m.profile as Record<string, unknown>);
        },
      },
      runtimeOfMember: async () => fakeRuntime,
      runtimeFor: () => fakeRuntime,
      now: () => Date.UTC(2026, 11, 22, 2, 0, 0),
    };

    await propagateSharedUpdateToEnabledLanes(deps, "p1", "friendship", 28, {
      redLines: { values: ["smoking", "Late_Nights"], mode: "merge" },
      quietHours: [-1, 25],
      removeTags: [sensitiveTag!],
    });

    expect(savedProfiles).toHaveLength(1);
    expect(savedProfiles[0]?.redLines).toEqual(["late_nights", "smoking"]);
    expect(executedSql.some(q => q.includes("set prefs"))).toBe(false);
    expect(executedSql.some(q => q.includes("delete from network.entity_tags"))).toBe(false);
  });
});
