import type { StaffStep } from "@thenetwork/core/rules/staffPermissions";

const SERVICE_STEPS: readonly [RegExp, StaffStep, StaffStep][] = [
  [/^\/postings$/, "ReadPostings", "SavePosting"],
  [/^\/postings\/[^/]+\/close$/, "ClosePosting", "ClosePosting"],
  [/^\/employers\/[^/]+\/verify$/, "VerifyEmployer", "VerifyEmployer"],
  [/^\/safety\/home-help$/, "ReadHomeHelp", "ReadHomeHelp"],
  [/^\/safety\/home-help\/.+$/, "DecideHomeHelp", "DecideHomeHelp"],
  [/^\/review\/member-invitations$/, "ReadMemberInvitations", "DecideMemberInvitation"],
  [/^\/invite\/seed$/, "SeedInvitations", "SeedInvitations"],
  [/^\/members\/[^/]+\/verify$/, "VerifyMember", "VerifyMember"],
  [/^\/invite$/, "InviteMember", "InviteMember"],
  [/^\/signals$/, "ReadAgentSignals", "ReadAgentSignals"],
  [/^\/signals\/.+$/, "DecideAgentSignal", "DecideAgentSignal"],
  [/^\/privacy\/requests$/, "OpenPrivacyRequest", "OpenPrivacyRequest"],
  [/^\/privacy\/requests\/[^/]+\/confirm$/, "ConfirmPrivacyRequest", "ConfirmPrivacyRequest"],
  [/^\/privacy\/replay$/, "ReplayPrivacy", "ReplayPrivacy"],
  [/^\/inbound\/resolve$/, "ResolveInboundTurn", "ResolveInboundTurn"],
  [/^\/ops\/turns$/, "ReadTurnWatch", "ReadTurnWatch"],
  [/^\/(?:staff\/)?relay\/held$/, "ReadHeldRelay", "ReadHeldRelay"],
  [/^\/(?:staff\/)?relay\/[^/]+\/photo$/, "ReadHeldRelay", "ReadHeldRelay"],
  [/^\/(?:staff\/)?relay\/[^/]+\/(?:release|reject)$/, "DecideHeldRelay", "DecideHeldRelay"],
  [/^\/review\/judged(\/[^/]+\/\d+)?$/, "ReadJudgedReviews", "ReadJudgedReviews"],
  [/^\/review\/[^/]+\/stop$/, "StopApprovedReview", "StopApprovedReview"],
  [/^\/review\/[^/]+$/, "DecideReviewItem", "DecideReviewItem"],
  [/^\/safety\/(?:hold|ban|dismiss|lift|close|clear-minor|older-than-stated)$/, "DecideSafetyCase", "DecideSafetyCase"],
  [/^\/teen-intros$/, "DecideSafetyCase", "DecideSafetyCase"],
  [/^\/venues$/, "ReadVenues", "ReadVenues"],
  [/^\/venues\/[^/]+\/status$/, "UpdateVenueStatus", "UpdateVenueStatus"],
  [/^\/external-events$/, "ReadExternalEvents", "ReadExternalEvents"],
  [/^\/external-events\/[^/]+\/(?:review|rsvps)$/, "ReviewExternalEvent", "ReviewExternalEvent"],
  [/^\/matchmakers$/, "ReadMatchmakers", "ReadMatchmakers"],
  [/^\/matchmakers\/[^/]+\/status$/, "UpdateMatchmakerStatus", "UpdateMatchmakerStatus"],
  [/^\/ops\/cities$/, "ReadCityOps", "ReadCityOps"],
];

function normalizeStaffMethod(method: string): string | undefined {
  if (typeof method !== "string") return undefined;
  const trimmed = method.trim().toUpperCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeStaffPath(path: string): string | undefined {
  if (typeof path !== "string" || path.length === 0) return undefined;
  const queryIdx = path.indexOf("?");
  const hashIdx = path.indexOf("#");
  const cut = queryIdx === -1 ? hashIdx : hashIdx === -1 ? queryIdx : Math.min(queryIdx, hashIdx);
  const rawPath = cut === -1 ? path : path.slice(0, cut);
  if (!rawPath.startsWith("/") || /[\x00-\x1f\x7f\\]/.test(rawPath)) return undefined;
  const stripped = rawPath.replace(/\/+$/, "") || "/";
  if (stripped !== "/") {
    const segments = stripped.slice(1).split("/");
    for (const seg of segments) {
      if (seg.length === 0 || seg.trim().length === 0 || seg === "." || seg === "..") return undefined;
      let decoded: string;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        return undefined;
      }
      if (
        decoded.trim().length === 0
        || decoded === "."
        || decoded === ".."
        || /[/\\\x00-\x1f\x7f]/.test(decoded)
      ) {
        return undefined;
      }
    }
  }
  return stripped;
}

export function serviceStaffStep(method: string, path: string): StaffStep | undefined {
  const normalizedMethod = normalizeStaffMethod(method);
  const normalizedPath = normalizeStaffPath(path);
  if (!normalizedMethod || !normalizedPath) return undefined;
  const row = SERVICE_STEPS.find(([pattern]) => pattern.test(normalizedPath));
  return row ? (normalizedMethod === "GET" ? row[1] : row[2]) : undefined;
}
