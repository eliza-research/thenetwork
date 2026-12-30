// Readiness coaching for empty-state and photo-readiness blockers.
//
// Wires `photoReadinessDiagnostic` (love/appearance.ts) and `classifyEmptyStateRemedy`
// (engine humanVector.ts) into the service layer with strict privacy and safety invariants:
//   - Adults only (18+): minors never receive photo or readiness coaching.
//   - Zero aesthetic-score exposure: reads only `gate.*` / `aux.*` diagnostic codes and
//     runs `appearanceLeak` fail-closed on every generated coaching message.
//   - Stored photo readiness facets live as `agent_private` (`source = 'photo_rater'`),
//     are excluded from member exports, and are erased with photo ratings on delete/age-fail.
import { canBeMatched, type Facet, type MemberId } from "@thenetwork/core";
import {
  canRatePhotos,
  photoReadinessDiagnostic,
  type EmptyStateRemedy,
  type PhotoReadinessCode,
  type PhotoReadinessDiagnostic,
  type RatingSubject,
} from "@thenetwork/engine";
import { appearanceLeak } from "../../engine/src/packs/love/appearance.ts";

export const PHOTO_READINESS_PREFIX = "photo_readiness:";

const VALID_PHOTO_READINESS_CODES: ReadonlySet<PhotoReadinessCode> = new Set([
  "add_more_photos",
  "ensure_single_adult_visible",
  "show_face_clearly",
  "improve_photo_quality",
  "improve_lighting",
  "warmer_expression",
]);

export function photoReadinessFacetId(memberId: MemberId): string {
  return `${memberId}:photo_readiness`;
}

export function photoReadinessFacet(
  memberId: MemberId,
  subject: RatingSubject,
  diagnostic: PhotoReadinessDiagnostic,
  at: number,
): Facet {
  if (!canRatePhotos(subject)) {
    throw new Error("photo readiness diagnostics are for verified adults only");
  }
  if (!Number.isFinite(at)) {
    throw new RangeError("photo readiness timestamp must be finite");
  }
  const usable = Number.isFinite(diagnostic.usablePhotoCount)
    ? Math.max(0, Math.floor(diagnostic.usablePhotoCount))
    : 0;
  const codes = Array.isArray(diagnostic.codes)
    ? [...new Set(diagnostic.codes)].filter(c => VALID_PHOTO_READINESS_CODES.has(c))
    : [];
  return {
    id: photoReadinessFacetId(memberId),
    memberId,
    kind: "fact",
    value: "photo readiness diagnostic (internal)",
    tags: [
      `${PHOTO_READINESS_PREFIX}ready=${diagnostic.ready ? "1" : "0"}`,
      `${PHOTO_READINESS_PREFIX}usable=${usable}`,
      ...codes.map(code => `${PHOTO_READINESS_PREFIX}code=${code}`),
    ],
    scope: "agent_private",
    provenance: "inferred",
    confidence: 1,
    validFrom: at,
    observedAt: at,
    inferred: true,
    confirmedByMember: false,
  };
}

export function parsePhotoReadiness(tags: readonly string[]): PhotoReadinessDiagnostic | undefined {
  let ready: boolean | undefined;
  let usablePhotoCount = 0;
  const codes: PhotoReadinessCode[] = [];
  for (const tag of tags) {
    if (!tag.startsWith(PHOTO_READINESS_PREFIX)) continue;
    const body = tag.slice(PHOTO_READINESS_PREFIX.length);
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const key = body.slice(0, eq);
    const val = body.slice(eq + 1);
    if (key === "ready") {
      if (val === "1") ready = true;
      else if (val === "0") ready = false;
    } else if (key === "usable") {
      if (/^\d+$/.test(val)) {
        const n = Number(val);
        if (Number.isSafeInteger(n) && n >= 0) usablePhotoCount = n;
      }
    } else if (key === "code" && VALID_PHOTO_READINESS_CODES.has(val as PhotoReadinessCode)) {
      if (!codes.includes(val as PhotoReadinessCode)) codes.push(val as PhotoReadinessCode);
    }
  }
  if (ready === undefined) return undefined;
  return {
    ready,
    usablePhotoCount,
    codes,
    scope: "agent_private",
  };
}

const PHOTO_TIP_BY_CODE: Readonly<Record<PhotoReadinessCode, string>> = {
  ensure_single_adult_visible: "include solo shots with just you in frame instead of group pictures",
  add_more_photos: "add 2 to 4 recent photos so matches get a genuine sense of you",
  show_face_clearly: "include a clear front-facing shot without sunglasses or heavy shadows",
  improve_photo_quality: "use sharp, uncropped originals instead of blurry screenshots",
  improve_lighting: "pick natural daylight or even lighting so details come through clearly",
  warmer_expression: "add a relaxed, natural candid or smile where you feel at ease",
};

const PHOTO_CODE_PRIORITY: readonly PhotoReadinessCode[] = [
  "ensure_single_adult_visible",
  "add_more_photos",
  "show_face_clearly",
  "improve_lighting",
  "improve_photo_quality",
  "warmer_expression",
];

function joinTips(tips: readonly string[]): string {
  if (tips.length === 0) return "";
  if (tips.length === 1) return tips[0]!;
  if (tips.length === 2) return `${tips[0]} and ${tips[1]}`;
  return `${tips.slice(0, -1).join(", ")}, and ${tips[tips.length - 1]}`;
}

/**
 * Turn a private `PhotoReadinessDiagnostic` into warm, actionable, non-judgmental guidance.
 * Never mentions ratings, scores, attractiveness, body types, or internal signals; fails closed
 * if `appearanceLeak` detects any forbidden pattern.
 */
export function photoReadinessCoachingText(
  diagnostic: PhotoReadinessDiagnostic | null | undefined,
): string | null {
  if (!diagnostic || diagnostic.ready || diagnostic.codes.length === 0) return null;
  const ordered = PHOTO_CODE_PRIORITY.filter(code => diagnostic.codes.includes(code)).slice(0, 2);
  if (!ordered.length) return null;
  const tips = ordered.map(code => PHOTO_TIP_BY_CODE[code]);
  const text = `Quick tip while I line up intros for you: it helps to ${joinTips(tips)}. Text ADD PHOTOS anytime if you want a fresh upload link.`;
  return appearanceLeak(text) === null ? text : null;
}

/**
 * Build non-judgmental readiness coaching copy from a classified `EmptyStateRemedy`.
 * Never emits coaching for minors or non-coaching stages, and fails closed on `appearanceLeak`.
 */
export function emptyStateCoachingText(
  remedy: EmptyStateRemedy | null | undefined,
  photoDiag?: PhotoReadinessDiagnostic | null,
): string | null {
  if (!remedy) return null;
  if (!Array.isArray(remedy.diagnosticCodes) || remedy.diagnosticCodes.includes("minor_single_player_only")) return null;
  if (remedy.stage !== "readiness_coaching" && remedy.remedyKind !== "widen_radius_or_schedule") {
    return null;
  }

  let text: string | null = null;
  switch (remedy.remedyKind) {
    case "photo_readiness_coaching":
      if (photoDiag?.ready) return null;
      text = photoReadinessCoachingText(photoDiag)
        ?? "Quick tip while I line up intros for you: adding 2 to 4 clear, well-lit solo photos helps matches get a real sense of you. Text ADD PHOTOS anytime for a private upload link.";
      break;
    case "clarify_intent":
      text = "I want to find the right person for you, and a tiny bit more detail helps a lot — what kind of person or plan are you most excited to meet for right now?";
      break;
    case "enrich_facets":
      text = "I'm still building a clear picture of what you're into so I only send great intros. Reply with a couple of favorite interests, neighborhoods, or times you're usually free.";
      break;
    case "step_ahead_recalibrate":
      text = "Senior mentors in a narrow niche can take a little longer to line up. If you're also open to peer-level builders or adjacent topics in the meantime, tell me what sounds fun and I can widen the search.";
      break;
    case "widen_radius_or_schedule":
      text = "Things are a bit quiet in your exact neighborhood and time window right now. If you're open to another nearby area or an extra day of the week, let me know and I'll expand your options.";
      break;
    default:
      return null;
  }
  return text && appearanceLeak(text) === null ? text : null;
}

/**
 * Resolve a member's photo readiness diagnostic for `love`:
 * prefers a stored Clef `photo_readiness` diagnostic when photos exist; if the verified adult
 * has zero stored photos, delegates directly to `photoReadinessDiagnostic(subject, [])`.
 */
export function resolveLovePhotoReadiness(input: {
  age: number | undefined;
  ageVerified: boolean;
  storedPhotoCount: number;
  storedDiagnostic?: PhotoReadinessDiagnostic;
}): PhotoReadinessDiagnostic | null {
  if (!canBeMatched(input.age) || !input.ageVerified) return null;
  const subject: RatingSubject = { age: input.age!, ageVerified: true };
  const photoCount = Number.isFinite(input.storedPhotoCount) ? Math.floor(input.storedPhotoCount) : 0;
  if (photoCount <= 0) {
    return photoReadinessDiagnostic(subject, []);
  }
  if (input.storedDiagnostic) return input.storedDiagnostic;
  if (photoCount === 1) {
    return {
      ready: false,
      usablePhotoCount: 1,
      codes: ["add_more_photos"],
      scope: "agent_private",
    };
  }
  return null;
}
