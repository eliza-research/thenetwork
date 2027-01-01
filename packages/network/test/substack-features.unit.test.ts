import { describe, expect, test } from "vitest";
import { LeakGuard } from "@thenetwork/core";
import {
  adultsOnly,
  photoReadinessDiagnostic,
  type EmptyStateRemedy,
  type PhotoReadinessCode,
  type PhotoReadinessDiagnostic,
} from "@thenetwork/engine";
import { appearanceLeak } from "../../engine/src/packs/love/appearance.ts";
import { WorkersAIClefRater } from "../../engine/src/packs/love/clef.ts";
import {
  emptyStateCoachingText,
  parsePhotoReadiness,
  photoReadinessCoachingText,
  photoReadinessFacet,
  resolveLovePhotoReadiness,
} from "../service/readiness-coaching.ts";
import {
  companyMatchesWorkEmailDomain,
  FREE_CONSUMER_EMAIL_DOMAINS,
  isFreeConsumerEmailDomain,
  normalizeEmailDomain,
  parseWorkEmail,
} from "../service/employer-verification.ts";

describe("Track 5 unit: readiness coaching (photoReadinessDiagnostic + classifyEmptyStateRemedy)", () => {
  test("photoReadinessCoachingText covers every diagnostic code with non-judgmental, leak-free copy", () => {
    const allCodes: PhotoReadinessCode[] = [
      "add_more_photos",
      "ensure_single_adult_visible",
      "show_face_clearly",
      "improve_photo_quality",
      "improve_lighting",
      "warmer_expression",
    ];
    const guard = new LeakGuard({ canaryShapes: true, contacts: true });
    for (const code of allCodes) {
      const diag: PhotoReadinessDiagnostic = {
        ready: false,
        usablePhotoCount: code === "ensure_single_adult_visible" ? 0 : 1,
        codes: [code],
        scope: "agent_private",
      };
      const text = photoReadinessCoachingText(diag);
      expect(text).toBeTruthy();
      expect(appearanceLeak(text!)).toBeNull();
      expect(guard.check(text!)).toEqual([]);
    }
    expect(photoReadinessCoachingText({ ready: true, usablePhotoCount: 3, codes: [], scope: "agent_private" })).toBeNull();
  });

  test("photoReadinessFacet round-trips privately and refuses minors", () => {
    const diag: PhotoReadinessDiagnostic = {
      ready: false,
      usablePhotoCount: 1,
      codes: ["add_more_photos", "improve_lighting"],
      scope: "agent_private",
    };
    const facet = photoReadinessFacet("m1", { age: 29, ageVerified: true }, diag, 1_700_000_000_000);
    expect(facet.scope).toBe("agent_private");
    expect(facet.tags.some(t => t.startsWith("appearance:"))).toBe(false);
    expect(parsePhotoReadiness(facet.tags)).toEqual(diag);

    expect(() => photoReadinessFacet("minor1", { age: 16, ageVerified: true }, diag, 1_700_000_000_000)).toThrow();
    expect(() => photoReadinessFacet("unver1", { age: 29, ageVerified: false }, diag, 1_700_000_000_000)).toThrow();
  });

  test("emptyStateCoachingText produces coaching for readiness stages and refuses minors or cooldowns", () => {
    const base: Omit<EmptyStateRemedy, "stage" | "remedyKind" | "diagnosticCodes"> = {
      intentId: "i1",
      memberId: "m1",
      engineReason: "no_candidates",
      connectionType: "love",
      involvesOtherMembers: false,
    };
    for (const kind of ["photo_readiness_coaching", "clarify_intent", "enrich_facets", "step_ahead_recalibrate"] as const) {
      const text = emptyStateCoachingText({ ...base, stage: "readiness_coaching", remedyKind: kind, diagnosticCodes: [] });
      expect(text).toBeTruthy();
      expect(appearanceLeak(text!)).toBeNull();
    }
    expect(emptyStateCoachingText({
      ...base,
      stage: "readiness_coaching",
      remedyKind: "photo_readiness_coaching",
      diagnosticCodes: ["minor_single_player_only"],
    })).toBeNull();
    expect(emptyStateCoachingText({
      ...base,
      stage: "single_player_concierge",
      remedyKind: "wait_budget_cooldown",
      diagnosticCodes: ["attention_cap_active"],
    })).toBeNull();
    expect(resolveLovePhotoReadiness({ age: 17, ageVerified: true, storedPhotoCount: 0 })).toBeNull();
    expect(resolveLovePhotoReadiness({ age: 28, ageVerified: true, storedPhotoCount: 0 })).toEqual(
      photoReadinessDiagnostic({ age: 28, ageVerified: true }, []),
    );
  });

  test("WorkersAIClefRater.rateWithReadiness computes readiness in one pass and adultsOnly blocks minors", async () => {
    let calls = 0;
    const rawRater = new WorkersAIClefRater({
      accountId: "acct",
      token: "tok",
      fetch: async () => {
        calls++;
        return new Response(JSON.stringify({
          success: true,
          result: {
            answers: {
              "gate.one_adult": { type: "noul", noul: 0.2 },
              "gate.face_visible": { type: "noul", noul: 0.3 },
              "aux.photo_quality": { type: "score", score: 1 },
              "aux.expression": { type: "score", score: 2 },
            },
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    const rater = adultsOnly(rawRater);
    const minorOut = await rater.rateWithReadiness!({ age: 16, ageVerified: true }, [{ id: "p1", bytes: new Uint8Array([0xff, 0xd8, 0xff]) }]);
    expect(minorOut).toEqual({ score: null, readiness: null });
    expect(calls).toBe(0);

    const adultOut = await rater.rateWithReadiness!({ age: 28, ageVerified: true }, [{ id: "p1", bytes: new Uint8Array([0xff, 0xd8, 0xff]) }]);
    expect(calls).toBe(1);
    expect(adultOut.score).toBeNull();
    expect(adultOut.readiness).toEqual({
      ready: false,
      usablePhotoCount: 0,
      codes: ["ensure_single_adult_visible", "add_more_photos"],
      scope: "agent_private",
    });
  });
});

describe("Track 5 unit: employer work-email domain verification rules", () => {
  test("rejects free consumer and disposable email domains including subdomains", () => {
    for (const domain of ["gmail.com", "yahoo.com", "outlook.com", "icloud.com", "proton.me", "hotmail.com", "mailinator.com"]) {
      expect(FREE_CONSUMER_EMAIL_DOMAINS.has(domain)).toBe(true);
      expect(isFreeConsumerEmailDomain(domain)).toBe(true);
      expect(isFreeConsumerEmailDomain(`team.${domain}`)).toBe(true);
      expect(companyMatchesWorkEmailDomain("Acme", domain)).toEqual({ ok: false, reason: "free_email_domain" });
    }
    expect(isFreeConsumerEmailDomain("acme.com")).toBe(false);
    expect(isFreeConsumerEmailDomain("peon.biz")).toBe(false);
  });

  test("normalizes domains and matches corporate emails to company names and explicit company domains", () => {
    expect(normalizeEmailDomain("https://www.Acme.com/careers?ref=1")).toBe("acme.com");
    expect(parseWorkEmail("  Jane.Doe@Acme.COM ")).toEqual({
      email: "jane.doe@acme.com",
      local: "jane.doe",
      domain: "acme.com",
    });
    expect(companyMatchesWorkEmailDomain("Acme Corp", "acme.com")).toEqual({ ok: true, matchedDomain: "acme.com" });
    expect(companyMatchesWorkEmailDomain("Acme Labs", "eng.acme.com", "https://www.acme.com")).toEqual({
      ok: true,
      matchedDomain: "acme.com",
    });
    expect(companyMatchesWorkEmailDomain("Acme Ltd", "acme.co.uk")).toEqual({ ok: true, matchedDomain: "acme.co.uk" });
    expect(companyMatchesWorkEmailDomain("Acme Corp", "rival.io")).toEqual({
      ok: false,
      reason: "company_domain_mismatch",
    });
    expect(companyMatchesWorkEmailDomain("Acme Corp", "rival.io", "acme.com")).toEqual({
      ok: false,
      reason: "company_domain_mismatch",
    });
    expect(companyMatchesWorkEmailDomain("Acme Corp", "acme.com", "gmail.com")).toEqual({
      ok: false,
      reason: "free_email_domain",
    });
    // Security regression: caller-supplied companyDomain MUST match company (no arbitrary domain spoof).
    expect(companyMatchesWorkEmailDomain("OpenAI", "spoof.attacker.xyz", "attacker.xyz")).toEqual({
      ok: false,
      reason: "company_domain_mismatch",
    });
    expect(companyMatchesWorkEmailDomain("OpenAI", "me@attacker.xyz".split("@")[1]!, "attacker.xyz")).toEqual({
      ok: false,
      reason: "company_domain_mismatch",
    });
    expect(companyMatchesWorkEmailDomain("OpenAI", "openai.attacker.com", "openai.attacker.com")).toEqual({
      ok: false,
      reason: "company_domain_mismatch",
    });
  });
});
