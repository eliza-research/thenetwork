// spec/lineRouting.md, "Story: Reach the groups I joined from The Network"
import { describe, expect, test } from "vitest";
import { Accounts, updateMemberDomains } from "../../platform/src/accounts.ts";
import { APPS, type AppId } from "../../platform/src/apps.ts";
import { MemoryPeopleStore, type Membership, type PeopleStore } from "../../platform/src/store.ts";
import type { NetworkRuntime } from "../service/runtime.ts";
import { enrolledText, parseMemberTagCommand } from "../service/service.ts";
import { shareExplicitTagsWithGroups, type SharedGroupDeps } from "../service/shared-groups.ts";
import { collectSharedBaseProfile, isGeneralShareableTag, propagateSharedUpdateToEnabledLanes, syncSharedProfileToTarget, type UnifiedProfileDeps } from "../service/unified-profile.ts";
import { styleViolations } from "../src/copy.ts";
import { Mini } from "./mini.ts";

describe("explicit add-tag privacy unit checks", () => {
  test("enrolledText offers explicit 'add tag climbing' in one line and passes SMS style rules", () => {
    for (const subset of [[APPS.friendship], [APPS.friendship, APPS.career], [APPS.friendship, APPS.love, APPS.career]]) {
      const text = enrolledText(subset, true);
      expect(text).toContain("add tag climbing");
      expect(text).toContain("https://ntwrk.party/connect");
      expect(styleViolations(text, { contactAllow: ["https://ntwrk.party/connect"] })).toEqual([]);
    }
  });

  test("parseMemberTagCommand separates explicit CLI 'add tag' from natural prose and rejects sensitive free text", () => {
    expect(parseMemberTagCommand("add tag climbing")).toEqual({ kind: "cli", action: "add", phrase: "climbing" });
    expect(parseMemberTagCommand("remove tag climbing")).toEqual({ kind: "cli", action: "remove", phrase: "climbing" });
    expect(parseMemberTagCommand("I'm really into pottery")).toEqual({ kind: "natural", add: ["pottery"], remove: [] });
    for (const freeText of [
      "I have a chronic health condition and love climbing.",
      "Waiting on my immigration visa in Brooklyn.",
      "Soy gay y busco novio.",
      "I love climbing and bouldering in Greenpoint.",
    ]) {
      expect(parseMemberTagCommand(freeText), freeText).toBeUndefined();
    }
  });

  test("isGeneralShareableTag respects lane ontology and blocks sensitive, substance, protected, and lane-only tags", () => {
    expect(isGeneralShareableTag("interest:climbing", "friendship", false)).toBe(true);
    expect(isGeneralShareableTag("interest:climbing", "love", false)).toBe(true);
    expect(isGeneralShareableTag("interest:climbing", "career", false)).toBe(false);
    expect(isGeneralShareableTag("skill:design", "career", false)).toBe(true);
    expect(isGeneralShareableTag("lifestyle:420_friendly", "friendship", false)).toBe(false);
    expect(isGeneralShareableTag("love:orientation:lesbian", "friendship", false)).toBe(false);
    expect(isGeneralShareableTag("career:employer:acme", "friendship", false)).toBe(false);
    expect(isGeneralShareableTag("interest:climbing", "friendship", true)).toBe(true);
  });

  test("ConsentNetwork.learnSharedTags learns only valid canonical tags for eligible adult members and ignores free text, minors, and opted-out members", async () => {
    const w = new Mini([
      { id: "adult", name: "Jordan", age: 30, area: "Greenpoint" },
      { id: "minor", name: "Alex", age: 30, area: "Greenpoint" },
      { id: "stopped", name: "Sam", age: 30, area: "Greenpoint" },
    ]);
    await w.say("minor", "Tengo 15 😅");
    await w.net.onInbound({ id: "stop-1", memberId: "stopped", body: "STOP", ts: w.clock.now(), channel: "sms", keyword: "STOP" });

    expect(w.net.learnSharedTags("adult", ["interest:climbing", "skill:design", "I have a chronic health condition"])).toBe(true);
    expect(w.net.learnSharedTags("minor", ["interest:climbing"])).toBe(false);
    expect(w.net.learnSharedTags("stopped", ["interest:climbing"])).toBe(false);

    const members = w.net.exportState().members;
    expect(members.find(m => m.id === "adult")?.learned.interests).toEqual(["climbing"]);
    expect(members.find(m => m.id === "adult")?.learned.skills).toEqual(["design"]);
    expect(members.find(m => m.id === "minor")?.learned.interests).toEqual([]);
    expect(members.find(m => m.id === "stopped")?.learned.interests).toEqual([]);
  });

  test("updateMemberDomains NEVER copies about notes from existing apps onto newly enabled domains", async () => {
    const saved = new Map<AppId, Membership>([
      ["ntwrk", {
        app: "ntwrk",
        personId: "p-1",
        memberId: "ntwrk_1",
        state: "active",
        review: null,
        firstName: "Jordan",
        profile: {
          homeCity: "nyc",
          neighborhood: "Greenpoint",
          about: "Recovering from surgery, waiting on immigration visa, loves climbing.",
          redLines: ["strict_sober"],
        },
        joinedAt: 1000,
        leftAt: null,
      }],
    ]);
    const domains: Array<{ personId: string; domain: "friendship" | "love" | "career"; enabled: boolean; originBrand: AppId; source: string; enabledAt: number }> = [];
    const store = {
      getPerson: async () => ({ id: "p-1", deletedAt: null }),
      phoneHashesOf: async () => ["hash-1"],
      isBanned: async () => false,
      heldPhones: async () => [],
      isSuppressed: async () => false,
      minorSignalOpen: async () => false,
      memberships: async () => [...saved.values()],
      listMemberDomains: async () => domains,
      setMemberDomain: async (row: { personId: string; domain: "friendship" | "love" | "career"; enabled: boolean; originBrand: AppId; source: string; at: number }) => {
        const idx = domains.findIndex(d => d.domain === row.domain);
        const next = { personId: row.personId, domain: row.domain, enabled: row.enabled, originBrand: row.originBrand, source: row.source, enabledAt: row.at };
        if (idx >= 0) domains[idx] = next;
        else domains.push(next);
      },
      getMembership: async (_personId: string, app: AppId) => saved.get(app),
      putMembership: async (m: Membership) => { saved.set(m.app, m); },
    } as unknown as PeopleStore;

    const result = await updateMemberDomains({
      store,
      personId: "p-1",
      age: 30,
      enable: ["friendship", "career"],
      originBrand: "ntwrk",
      now: 2000,
    });
    expect(result.applied.enabled).toEqual(["friendship", "career"]);
    for (const app of ["friendship", "career"] as const) {
      const m = saved.get(app)!;
      expect(m.profile.homeCity, app).toBe("nyc");
      expect(m.profile.neighborhood, app).toBe("Greenpoint");
      expect(m.profile.redLines, app).toEqual(["strict_sober"]);
      expect(m.profile.about, `${app} must never inherit about`).toBeUndefined();
    }
  });

  test("Accounts.join with about and multiple domains keeps about strictly on the origin app and leaves extra backing memberships about-free", async () => {
    const store = new MemoryPeopleStore();
    const accounts = new Accounts(store, {
      now: () => Date.UTC(2027, 0, 1, 12),
      hashKey: "test-hash-key-for-about-isolation",
      apps: id => APPS[id],
    });
    const phone = "+19175550199";
    const privateAbout = "Private health & visa update, looking for friends and career mentors.";
    const joined = await accounts.join(APPS.ntwrk, { e164: phone, personId: null }, {
      firstName: "Jordan",
      age: 30,
      homeCity: "nyc",
      neighborhood: "Greenpoint",
      about: privateAbout,
      domains: ["friendship", "love", "career"],
      consent: { sms: true, wording: APPS.ntwrk.consent.text },
    });
    expect(joined.ok).toBe(true);
    if (!joined.ok) throw new Error("Expected join ok");
    const personId = joined.membership.personId;
    const hub = await store.getMembership(personId, "ntwrk");
    expect(hub?.profile.about).toBe(privateAbout);
    for (const app of ["friendship", "love", "career"] as const) {
      const extra = await store.getMembership(personId, app);
      expect(extra, `${app} provisioned`).toBeDefined();
      expect(extra!.profile.homeCity, app).toBe("nyc");
      expect(extra!.profile.neighborhood, app).toBe("Greenpoint");
      expect(extra!.profile.about, `${app} must never inherit about from Accounts.join`).toBeUndefined();
    }
  });

  test("unified-profile collect/sync/propagate NEVER copies about notes, respects private facets, and projects synced explicit tags via learnSharedTags", async () => {
    const memberships = new Map<AppId, Membership>([
      ["ntwrk", {
        app: "ntwrk",
        personId: "p-1",
        memberId: "ntwrk_1",
        state: "active",
        review: null,
        firstName: "Jordan",
        profile: { homeCity: "nyc", neighborhood: "Greenpoint", about: "Private medical note.", redLines: ["strict_sober"] },
        joinedAt: 1000,
        leftAt: null,
      }],
      ["friendship", {
        app: "friendship",
        personId: "p-1",
        memberId: "friend_1",
        state: "active",
        review: null,
        firstName: "Jordan",
        profile: { homeCity: "nyc" },
        joinedAt: 1500,
        leftAt: null,
      }],
    ]);
    const writtenEntityTags: string[] = [];
    const learnedTags: string[] = [];
    const makeRt = (app: AppId) => ({
      app: APPS[app],
      scoped: async (fn: (tx: unknown) => Promise<unknown>) => {
        const tx = Object.assign(
          async (strings: TemplateStringsArray, ...values: unknown[]) => {
            const q = strings.join(" ").toLowerCase();
            if (q.includes("from network.members")) return [{ prefs: null, home_area: app === "ntwrk" ? "Greenpoint" : null }];
            if (q.includes("privacy_scope = 'agent_private'")) return app === "ntwrk" ? [{ value: "chess", tags: ["chess"] }] : [];
            if (q.includes("from network.entity_tags")) return app === "ntwrk" ? [{ tag_id: "interest:climbing" }, { tag_id: "interest:chess" }] : [];
            if (q.includes("insert into network.entity_tags")) {
              writtenEntityTags.push(String(values[3]));
              return [];
            }
            return [];
          },
          { array: (arr: unknown[]) => arr },
        );
        return fn(tx);
      },
      unitOfWork: async (fn: (n: { learnSharedTags: (id: string, tags: readonly string[]) => boolean }) => unknown) =>
        fn({ learnSharedTags: (_id, tags) => { learnedTags.push(...tags); return true; } }),
    }) as unknown as NetworkRuntime;

    const rts: Record<AppId, NetworkRuntime> = { ntwrk: makeRt("ntwrk"), friendship: makeRt("friendship"), love: makeRt("love"), career: makeRt("career") };
    const deps: UnifiedProfileDeps = {
      people: {
        memberships: async () => [...memberships.values()],
        getMembership: async (_p, app) => memberships.get(app),
        putMembership: async m => { memberships.set(m.app, m); },
      },
      runtimeOfMember: async app => rts[app],
      runtimeFor: app => rts[app],
      now: () => 3000,
    };

    const base = await collectSharedBaseProfile(deps, "p-1", "friendship");
    expect("about" in base).toBe(false);
    expect(base.generalTags).toEqual(["interest:climbing"]);

    await syncSharedProfileToTarget(deps, "p-1", { app: "friendship", memberId: "friend_1", runtime: rts.friendship, age: 30 }, base);
    expect(memberships.get("friendship")!.profile.about).toBeUndefined();
    expect(writtenEntityTags).toEqual(["interest:climbing"]);
    expect(learnedTags).toEqual(["interest:climbing"]);

    await propagateSharedUpdateToEnabledLanes(deps, "p-1", "ntwrk", 30, { neighborhood: "Williamsburg" });
    expect(memberships.get("friendship")!.profile.about).toBeUndefined();
    expect(memberships.get("friendship")!.profile.neighborhood).toBe("Williamsburg");
  });

  test("shareExplicitTagsWithGroups enforces adult/hold/stopped/enabled/private/runtime guards and lane ontology", async () => {
    const state = {
      age: 30,
      minorSignal: false,
      held: false,
      stopped: false,
      enabledDomains: ["friendship", "career"] as Array<"friendship" | "love" | "career">,
      privateInFriends: [] as string[],
      runtimeEligible: true,
    };
    const learnedByApp: Record<string, string[]> = { friendship: [], love: [], career: [] };
    const sqlTagsByApp: Record<string, string[]> = { friendship: [], love: [], career: [] };

    const makeRt = (app: AppId) => {
      const unit: { memberCommand?: (tx: unknown) => Promise<void> } = {};
      return {
        id: `${app}:nyc`,
        app: APPS[app],
        unit,
        scoped: async (fn: (tx: unknown) => Promise<unknown>) => {
          const tx = async (strings: TemplateStringsArray) => {
            const q = strings.join(" ").toLowerCase();
            if (q.includes("privacy_scope = 'agent_private'") && app === "friendship") {
              return state.privateInFriends.map(v => ({ value: v, tags: [v] }));
            }
            return [];
          };
          return fn(tx);
        },
        unitOfWork: async (fn: (n: { learnSharedTags: (id: string, tags: readonly string[]) => boolean }) => unknown) => {
          unit.memberCommand = undefined;
          const result = fn({
            learnSharedTags: (_id, tags) => {
              if (!state.runtimeEligible) return false;
              learnedByApp[app]!.push(...tags);
              return true;
            },
          });
          const cmd = unit.memberCommand as ((tx: unknown) => Promise<void>) | undefined;
          if (cmd) {
            await cmd(async (_strings: TemplateStringsArray, ...values: unknown[]) => {
              sqlTagsByApp[app]!.push(String(values[3]));
              return [];
            });
          }
          return result;
        },
      } as unknown as NetworkRuntime;
    };

    const rts: Record<AppId, NetworkRuntime> = { ntwrk: makeRt("ntwrk"), friendship: makeRt("friendship"), love: makeRt("love"), career: makeRt("career") };
    const deps: SharedGroupDeps = {
      apps: APPS,
      accounts: {
        activeMembership: async (app: { id: AppId }) => {
          if (state.stopped) return undefined;
          if (app.id === "love") return undefined; // unjoined
          return { person: { id: "p-1" }, membership: { memberId: `${app.id}_1` } };
        },
        memberDomains: async () => ({ enabledDomains: state.enabledDomains }),
        lowestAge: async () => state.age,
        hasActiveSafetyHoldOrQuarantine: async () => state.held,
      } as unknown as SharedGroupDeps["accounts"],
      people: {
        minorSignalOpen: async () => state.minorSignal,
      } as unknown as SharedGroupDeps["people"],
      runtimeOfMember: async app => rts[app],
      now: () => 5000,
      log: () => {},
    };

    // Eligible adult: climbing -> friendship only (Hire blocks leisure interest); design -> career & friendship
    const shared = await shareExplicitTagsWithGroups(deps, "ntwrk", "+19175550101", ["interest:climbing", "skill:design"]);
    expect(shared).toEqual(["friendship", "career"]);
    expect(learnedByApp.friendship).toEqual(["interest:climbing", "skill:design"]);
    expect(sqlTagsByApp.friendship).toEqual(["interest:climbing", "skill:design"]);
    expect(learnedByApp.career).toEqual(["skill:design"]);
    expect(sqlTagsByApp.career).toEqual(["skill:design"]);
    expect(learnedByApp.love).toEqual([]);

    // Reset & verify private facet blocks tag in target group
    learnedByApp.friendship = []; sqlTagsByApp.friendship = [];
    state.privateInFriends = ["climbing"];
    expect(await shareExplicitTagsWithGroups(deps, "ntwrk", "+19175550101", ["interest:climbing"])).toEqual([]);
    expect(learnedByApp.friendship).toEqual([]);
    state.privateInFriends = [];

    // Turned-off domain blocks sharing
    state.enabledDomains = ["career"];
    expect(await shareExplicitTagsWithGroups(deps, "ntwrk", "+19175550101", ["interest:climbing"])).toEqual([]);
    state.enabledDomains = ["friendship", "career"];

    // Runtime hold/ineligibility blocks BOTH learned state AND entity_tags atomically
    state.runtimeEligible = false;
    expect(await shareExplicitTagsWithGroups(deps, "ntwrk", "+19175550101", ["interest:climbing"])).toEqual([]);
    expect(sqlTagsByApp.friendship).toEqual([]);
    state.runtimeEligible = true;

    // Minor age, minorSignal, safety hold, and STOP each block sharing completely
    for (const mutate of [
      () => { state.age = 17; },
      () => { state.age = 30; state.minorSignal = true; },
      () => { state.minorSignal = false; state.held = true; },
      () => { state.held = false; state.stopped = true; },
    ]) {
      mutate();
      expect(await shareExplicitTagsWithGroups(deps, "ntwrk", "+19175550101", ["interest:climbing"])).toEqual([]);
      expect(learnedByApp.friendship).toEqual([]);
      expect(sqlTagsByApp.friendship).toEqual([]);
    }
  });
});
