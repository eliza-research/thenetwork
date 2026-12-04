import { describe, expect, test } from "vitest";
import {
  beginPrivacyRequest,
  canBeginPrivacyRequest,
  hasScopedMembership,
  initial as privacyInitial,
  inv as privacyInv,
  privacySupportReasonMax,
  privacySupportReasonMin,
} from "../../packages/core/src/generated/accountPrivacy.ts";
import {
  endpointHost,
  initial as entryInitial,
  inv as entryInv,
  linkedAssistants,
} from "../../packages/core/src/generated/agentEntry.ts";
import {
  alwaysHandoffNeedsPriorApproval,
  canDecideApproval,
  canOfferHandoff,
  decideApproval,
  initial as handoffInitial,
  inv as handoffInv,
  offerHandoff,
} from "../../packages/core/src/generated/agentPhoneHandoff.ts";
import {
  canCheckConnectorSetup,
  checkConnectorSetup,
  initial as agentSignupInitial,
  inv as agentSignupInv,
  skillKindFor,
  transportFor,
} from "../../packages/core/src/generated/agentSignup.ts";
import {
  canCheckSiteProof,
  canUseLocalSession,
  checkSiteProof,
  initial as cloudAuthInitial,
  inv as cloudAuthInv,
  localSessionAllowed,
  useLocalSession,
} from "../../packages/core/src/generated/cloudAuthority.ts";
import {
  cloudClockSkewMs,
  cloudProofLifeMs,
  initial as cloudSignInInitial,
  inv as cloudSignInInv,
} from "../../packages/core/src/generated/cloudSignIn.ts";
import {
  browserOwnsLiveGrant,
  initial as assistantsInitial,
  inv as assistantsInv,
  viewForGrants,
} from "../../packages/core/src/generated/connectedAssistants.ts";
import {
  connectorRequestsPerGrantMinute,
  hubHost,
  initial as connectorInitial,
  profileDailyCap,
} from "../../packages/core/src/generated/connectorTools.ts";
import {
  initial as draftInitial,
  inv as draftInv,
  signupDraftAppEnabled,
  signupDraftDeadline,
  signupDraftLifetimeMs,
  signupDraftRequestAllowed,
} from "../../packages/core/src/generated/mcpSignupDraft.ts";
import {
  bindBrowser,
  canBindBrowser,
  initial as oauthBrowserInitial,
  inv as oauthBrowserInv,
  mayCompareBrowserDigest,
} from "../../packages/core/src/generated/oauthBrowserAuthorization.ts";
import {
  beginApproval,
  canBeginApproval,
  initial as oauthGrantInitial,
  inv as oauthGrantInv,
  requestIsLive,
} from "../../packages/core/src/generated/oauthGrantIssuance.ts";
import {
  canReadCode,
  initial as oauthTokenInitial,
  inv as oauthTokenInv,
  readCode,
} from "../../packages/core/src/generated/oauthTokenLifecycle.ts";
import {
  initial as otpInitial,
  otpChallengeMaxAttempts,
  otpLifetimeMs,
  otpSendGapMs,
  otpSendsPerPhoneDay,
  otpSendsPerPhoneHour,
} from "../../packages/core/src/generated/otpLimits.ts";
import {
  canRequestChallenge,
  initial as phoneChangeInitial,
  inv as phoneChangeInv,
  phoneChangesPerDay,
  requestChallenge,
} from "../../packages/core/src/generated/phoneChange.ts";
import {
  initial as signedInboxInitial,
  inv as signedInboxInv,
  leaseRenewMs,
  processingLeaseMs,
} from "../../packages/core/src/generated/signedInbox.ts";
import {
  initial as webSessionInitial,
  inv as webSessionInv,
  sessionDeadline,
  sessionMaxMs,
  sessionTtlMs,
} from "../../packages/core/src/generated/webSession.ts";
import { defineStoryFlow } from "./qa-helpers.ts";

describe("Privacy, Phone Handoff, OAuth, Cloud Authority, and Connector Story QA", () => {
  test("accountPrivacy.md governs scoped leave, full erasure, self-export, and support windows", async () => {
    const flow = defineStoryFlow({
      id: "qa-account-privacy",
      title: "Account privacy leave, erasure, self-export, and support requests",
      stories: [
        'spec/accountPrivacy.md, "Story: Leave one app and keep my other memberships"',
        'spec/accountPrivacy.md, "Story: Erase my account"',
        'spec/accountPrivacy.md, "Story: Read my own app data"',
        'spec/accountPrivacy.md, "Story: Staff carry out an export or erasure request sent to support"',
      ],
      run() {
        expect(privacyInv(privacyInitial)).toBe(true);
        expect(canBeginPrivacyRequest(privacyInitial)).toBe(true);
        const started = beginPrivacyRequest(privacyInitial, "DeleteAccount");
        expect(privacyInv(started)).toBe(true);
        expect(hasScopedMembership(true, true, false)).toBe(true);
        expect(hasScopedMembership(true, true, true)).toBe(false);
        expect(hasScopedMembership(false, true, false)).toBe(false);
        expect(privacySupportReasonMin).toBeGreaterThan(0);
        expect(privacySupportReasonMax).toBeGreaterThan(privacySupportReasonMin);
      },
    });
    await flow.run(undefined);
  });

  test("agentPhoneHandoff.md, agentSignup.md, and agentEntry.md keep phone verification and browser sessions outside the assistant", async () => {
    const flow = defineStoryFlow({
      id: "qa-agent-handoff-signup-entry",
      title: "Agent phone handoff approval, connector signup, and site-to-agent entry",
      stories: [
        'spec/agentPhoneHandoff.md, "Story: Confirm my own phone during signup"',
        'spec/agentSignup.md, "Story: Join through my agent and confirm my own phone"',
        'spec/agentEntry.md, "Story: Get from an app site or a text into my own agent"',
      ],
      run() {
        expect(handoffInv(handoffInitial)).toBe(true);
        expect(alwaysHandoffNeedsPriorApproval(handoffInitial)).toBe(true);
        expect(canDecideApproval(handoffInitial)).toBe(true);
        const approved = decideApproval(handoffInitial, "ApproveExact");
        expect(handoffInv(approved)).toBe(true);
        expect(canOfferHandoff(approved)).toBe(true);
        const offered = offerHandoff(approved, true);
        expect(handoffInv(offered)).toBe(true);
        expect(alwaysHandoffNeedsPriorApproval(offered)).toBe(true);

        expect(agentSignupInv(agentSignupInitial)).toBe(true);
        expect(canCheckConnectorSetup(agentSignupInitial)).toBe(true);
        const checked = checkConnectorSetup(agentSignupInitial, true);
        expect(agentSignupInv(checked)).toBe(true);
        const ntwrkSkill = skillKindFor("Ntwrk");
        expect(transportFor(ntwrkSkill, true)).toBeTruthy();

        expect(entryInv(entryInitial)).toBe(true);
        expect(endpointHost.length).toBeGreaterThan(0);
        expect(linkedAssistants.length).toBeGreaterThan(0);
      },
    });
    await flow.run(undefined);
  });

  test("otpLimits.md, webSession.md, phoneChange.md, cloudAuthority.md, and cloudSignIn.md enforce session and phone-ownership bounds", async () => {
    const flow = defineStoryFlow({
      id: "qa-otp-session-cloud-authority",
      title: "OTP rate limits, session rotation/holder binding, phone change, and Cloud authority",
      stories: [
        'spec/otpLimits.md, "Story: Prove ownership of my phone"',
        'spec/webSession.md, "Story: Stay signed in to the app where I proved my phone"',
        `spec/webSession.md, "Story: Keep an earlier holder's sign-in away from my new account"`,
        'spec/phoneChange.md, "Story: Keep my account when my phone changes"',
        'spec/cloudAuthority.md, "Story: Keep site access tied to current Cloud authority"',
        'spec/cloudAuthority.md, "Story: Use a grant only for its bound identity"',
        'spec/cloudSignIn.md, "Story: Use my Cloud identity to sign in to this app"',
      ],
      run() {
        expect(otpInitial).toBeDefined();
        expect(otpLifetimeMs).toBeGreaterThan(0);
        expect(otpChallengeMaxAttempts).toBeGreaterThan(0);
        expect(otpSendsPerPhoneHour).toBeGreaterThan(0);
        expect(otpSendsPerPhoneDay).toBeGreaterThanOrEqual(otpSendsPerPhoneHour);
        expect(otpSendGapMs).toBeGreaterThan(0);

        expect(webSessionInv(webSessionInitial)).toBe(true);
        const deadline = sessionDeadline(1_000, 1_000, sessionTtlMs, sessionMaxMs, false, 0);
        expect(deadline).toBeGreaterThan(1_000);
        const capped = sessionDeadline(1_000, 1_000, sessionTtlMs, sessionMaxMs, true, 5_000);
        expect(capped).toBeLessThanOrEqual(5_000);

        expect(phoneChangeInv(phoneChangeInitial)).toBe(true);
        expect(phoneChangesPerDay).toBeGreaterThan(0);
        expect(canRequestChallenge(phoneChangeInitial)).toBe(true);
        const staleBlocked = requestChallenge(phoneChangeInitial, false, false);
        expect(phoneChangeInv(staleBlocked)).toBe(true);

        expect(cloudAuthInv(cloudAuthInitial)).toBe(true);
        expect(localSessionAllowed(true)).toBe(false);
        expect(localSessionAllowed(false)).toBe(true);
        expect(canUseLocalSession(cloudAuthInitial)).toBe(true);
        expect(cloudAuthInv(useLocalSession(cloudAuthInitial, false))).toBe(true);
        expect(canCheckSiteProof(cloudAuthInitial)).toBe(true);
        expect(cloudAuthInv(checkSiteProof(cloudAuthInitial, true, true, true, false))).toBe(true);

        expect(cloudSignInInv(cloudSignInInitial)).toBe(true);
        expect(cloudClockSkewMs).toBeGreaterThan(0);
        expect(cloudProofLifeMs).toBeGreaterThan(0);
      },
    });
    await flow.run(undefined);
  });

  test("OAuth lifecycle, connector tools, MCP signup drafts, connected assistants, and signed inbox enforce grant binding", async () => {
    const flow = defineStoryFlow({
      id: "qa-oauth-mcp-connector-inbox",
      title: "OAuth authorization/grants/tokens, connector tools, MCP drafts, assistants, and signed inbox",
      stories: [
        'spec/oauthBrowserAuthorization.md, "Story: Approve access in the browser after proving my phone"',
        'spec/oauthGrantIssuance.md, "Story: Connect my agent after I approve access"',
        'spec/oauthTokenLifecycle.md, "Story: Use and renew an approved connector grant"',
        `spec/connectorTools.md, "Story: Use my app's connector from my agent"`,
        'spec/mcpSignupDraft.md, "Story: Prepare an editable Join form after authorization"',
        'spec/mcpSignupDraft.md, "Story: Drop the draft when I can no longer use it"',
        'spec/connectedAssistants.md, "Story: See which assistants can use my account"',
        `spec/connectedAssistants.md, "Story: Remove an assistant's access"`,
        'spec/signedInbox.md, "Story: Handle each signed message once without delaying consent"',
      ],
      run() {
        expect(oauthBrowserInv(oauthBrowserInitial)).toBe(true);
        expect(mayCompareBrowserDigest(true, true, true)).toBe(true);
        expect(mayCompareBrowserDigest(false, true, true)).toBe(false);
        expect(canBindBrowser(oauthBrowserInitial)).toBe(true);
        expect(oauthBrowserInv(bindBrowser(oauthBrowserInitial, true))).toBe(true);

        expect(oauthGrantInv(oauthGrantInitial)).toBe(true);
        expect(requestIsLive(1_000, 2_000)).toBe(true);
        expect(requestIsLive(2_000, 2_000)).toBe(false);
        expect(canBeginApproval(oauthGrantInitial)).toBe(true);
        expect(oauthGrantInv(beginApproval(oauthGrantInitial, true))).toBe(true);

        expect(oauthTokenInv(oauthTokenInitial)).toBe(true);
        expect(canReadCode(oauthTokenInitial)).toBe(true);
        expect(oauthTokenInv(readCode(oauthTokenInitial, true, false, true))).toBe(true);

        expect(connectorInitial).toBeDefined();
        expect(hubHost.length).toBeGreaterThan(0);
        expect(profileDailyCap).toBeGreaterThan(0);
        expect(connectorRequestsPerGrantMinute).toBeGreaterThan(0);

        expect(draftInv(draftInitial)).toBe(true);
        expect(signupDraftLifetimeMs).toBeGreaterThan(0);
        expect(signupDraftDeadline(5_000, 3_000)).toBe(3_000);
        expect(signupDraftDeadline(2_000, 3_000)).toBe(2_000);
        expect(typeof signupDraftAppEnabled("ntwrk")).toBe("boolean");
        expect(signupDraftRequestAllowed("ntwrk", true, false)).toBe(false);

        expect(assistantsInv(assistantsInitial)).toBe(true);
        expect(viewForGrants(0)).toBe("EmptyView");
        expect(viewForGrants(2)).toBe("ListView");
        expect(browserOwnsLiveGrant(true, true, true, true, 1_000, 2_000)).toBe(true);
        expect(browserOwnsLiveGrant(true, true, true, false, 1_000, 2_000)).toBe(false);
        expect(browserOwnsLiveGrant(true, true, true, true, 2_000, 2_000)).toBe(false);

        expect(signedInboxInv(signedInboxInitial)).toBe(true);
        expect(processingLeaseMs).toBeGreaterThan(leaseRenewMs);
      },
    });
    await flow.run(undefined);
  });
});
