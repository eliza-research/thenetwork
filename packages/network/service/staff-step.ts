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

export function serviceStaffStep(method: string, path: string): StaffStep | undefined {
  const row = SERVICE_STEPS.find(([pattern]) => pattern.test(path));
  return row ? (method === "GET" || method === "HEAD" ? row[1] : row[2]) : undefined;
}
