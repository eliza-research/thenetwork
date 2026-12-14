# Story and model inventory

The product column follows links in the 72 stories and the model index. A dash means the story does not link to this source by either route. A link alone gives no evidence that the behavior runs.

## Standalone flows

| Flow | Product | Actions | Witnesses | Declared traces | Executable links |
|---|---|---:|---:|---:|---|
| [auth_edge](../../../spec/models/auth_edge.md) | F4 | 29 | 8 | 22 | otpLimits, webSession |
| [backup_restore](../../../spec/models/backup_restore.md) | F24, F36 | 4 | 7 | 5 | databaseRestore |
| [boot_config](../../../spec/models/boot_config.md) | F36 | 41 | 13 | 22 | bootPolicy |
| [candidate_pool](../../../spec/models/candidate_pool.md) | F11, F12, F26, F33 | 35 | 12 | 40 | candidateScreening, candidateSearch, datePackValue, groupFormation, pairValue, travelPresence, travelPresenceJourney |
| [chatjson_loop](../../../spec/models/chatjson_loop.md) | F4, F8 | 8 | 7 | 6 | chatRetry |
| [cloud_auth](../../../spec/models/cloud_auth.md) | F30 | 22 | 8 | 18 | cloudAuthority, cloudSignIn |
| [console_privacy](../../../spec/models/console_privacy.md) | F23, F27, F35 | 11 | 6 | 5 | staffPermissions |
| [console_views](../../../spec/models/console_views.md) | F35 | 23 | 10 | 5 | consoleMemberView |
| [engine_rules](../../../spec/models/engine_rules.md) | F11 | 16 | 5 | 10 | datingRadius, matchingBudgets, mutualOpenness |
| [external_event_bridge](../../../spec/models/external_event_bridge.md) | F55 | 15 | 5 | 13 | automatedReview, externalEventBridge, publicEventCatalog |
| [external_matchmaker](../../../spec/models/external_matchmaker.md) | F56 | 18 | 5 | 12 | automatedReview, externalMatchmaker |
| [identity_sagas](../../../spec/models/identity_sagas.md) | F3, F24, F25 | 39 | 11 | 28 | accountPrivacy, phoneChange |
| [join_age](../../../spec/models/join_age.md) | F3 | 44 | 7 | 41 | memberAge, textEnrollment |
| [marketing_campaign](../../../spec/models/marketing_campaign.md) | F59, F60 | 38 | 21 | 16 | marketingDevice, marketingPolicy |
| [matching_engine](../../../spec/models/matching_engine.md) | F9, F10, F11, F13, F14, F21, F22, F26, F33, F61 | 49 | 9 | 45 | boundedHelp, candidateSearch, datePackValue, emptyIntentFollowup, engineAsks, judgmentAttempt, judgmentRun, matchLane, memberStanding, pairValue, peonCandidateSearch, peonCapacity, repeatEncounter, selectionRun, slopAssignment, slopOnboarding, standingIntent |
| [meetup_coordination](../../../spec/models/meetup_coordination.md) | F54 | 23 | 9 | 12 | encounterFollowup, groupLateArrival, meetupArrival, meetupCoordination |
| [notify_capital](../../../spec/models/notify_capital.md) | F19, F34 | 44 | 7 | 26 | capitalLedger, capitalLevers, contributionHistory, meetingSettlement, notificationAcknowledgement, notificationDelivery, notificationDispatch |
| [oauth_mcp](../../../spec/models/oauth_mcp.md) | F7, F25, F30 | 66 | 13 | 59 | agentPhoneHandoff, authorizationPages, connectorTools, mcpSignupDraft, oauthBrowserAuthorization, oauthGrantIssuance, oauthTokenLifecycle |
| [observatory_sync](../../../spec/models/observatory_sync.md) | F35 | 36 | 13 | 10 | observatorySync |
| [opportunity](../../../spec/models/opportunity.md) | F8, F11, F12, F13, F15, F17, F19, F29 | 50 | 13 | 73 | automatedReview, meetingSettlement, memberRequest, memberRequestJourney, mutualConsentJourney, opportunityLifecycle, probeDispatch, probeReply, repeatEncounter, reviewContactJourney, reviewDeadline |
| [outbound_queue](../../../spec/models/outbound_queue.md) | F6, F11, F16, F18, F20, F23, F28, F29, F36 | 45 | 7 | 40 | outboundAdmission, outboundReceipt, outreachPolicy, participationBudgets, quietHours |
| [peon_manager_questions](../../../spec/models/peon_manager_questions.md) | F62 | 9 | 1 | 3 | peonHireDispatch |
| [phone_identity](../../../spec/models/phone_identity.md) | F3, F25 | 8 | 4 | 3 | phoneChange |
| [photo_relay_item](../../../spec/models/photo_relay_item.md) | F16, F31 | 36 | 8 | 34 | photoRelayItem, photoRelayReview |
| [photos_rating](../../../spec/models/photos_rating.md) | F31 | 57 | 19 | 32 | photoPolicy, photoRating, photoRetention |
| [plan_crew](../../../spec/models/plan_crew.md) | F12, F32 | 18 | 3 | 9 | crewOffer, friendsWeek, planDecision |
| [plan_run](../../../spec/models/plan_run.md) | F12, F17, F18, F22, F29, F32 | 27 | 7 | 20 | friendsPlanTimeChoice, friendsWeek, meetingSettlement, planDecision, planDispatch, planFormation, reviewedGroupJourney |
| [profile_learning](../../../spec/models/profile_learning.md) | F4, F5, F6, F7, F9, F19, F21, F61 | 52 | 10 | 25 | platformRetention, profileSuggestionReview, profileSuggestionSource, standingIntentManagement |
| [profile_read](../../../spec/models/profile_read.md) | F5, F24, F30 | 12 | 10 | 6 | profileFactEdit, profileSuggestionReview, savedProfileJourney, savedProfileRead |
| [relay](../../../spec/models/relay.md) | F16 | 33 | 7 | 40 | relayDecision, relayLifecycle |
| [review_desk](../../../spec/models/review_desk.md) | F8, F11, F14, F15, F22, F27, F33 | 54 | 17 | 37 | automatedReview, reviewDeadline, staffReview |
| [runtime_ops](../../../spec/models/runtime_ops.md) | F36 | 42 | 15 | 29 | backendHealth, backendLifecycle, costLedger, operationsTiming, opsAlertDispatch, platformRetention, runtimeUnit, weeklyBias |
| [safety_trust](../../../spec/models/safety_trust.md) | F14, F16, F20, F23 | 52 | 21 | 103 | safetyCase, staffSafetyService, trustLevel |
| [signup_age_eligibility](../../../spec/models/signup_age_eligibility.md) | F3 | 8 | 4 | 7 | authorizationPages, memberAge |
| [staff_console](../../../spec/models/staff_console.md) | F27, F35 | 67 | 14 | 52 | staffPermissions |
| [turn_consent](../../../spec/models/turn_consent.md) | F20, F28, F30 | 21 | 11 | 35 | carrierConsent, sharedContext, sharedLineConsentJourney, signedInbox, turnReceipt, turnReceiptJourney, webhookInbox |
| [venue_lifecycle](../../../spec/models/venue_lifecycle.md) | F53 | 16 | 8 | 23 | cityTravel, friendIntroAge, suggestionFlow, venueSelection |
| [work_intro](../../../spec/models/work_intro.md) | F57 | 21 | 6 | 17 | workIntroChannel |

## Executable rules

The QA count uses the repository plan. It counts stories with a test citation. The consumer column counts direct references in application source and dependent specs. It excludes tests and generated files. The first link gives a starting point for inspection. A zero can indicate a conformance model or a different import convention.

| Module | Product | Rules | Cited stories | Consumers |
|---|---|---:|---:|---:|
| [accountPrivacy](../../../spec/accountPrivacy.md) | F3, F24, F25 | 10 | 4/4 | [5](../../../packages/network/service/privacy-staff.ts) |
| [agentEntry](../../../spec/agentEntry.md) | F47 | 5 | 1/1 | [7](../../../deploy/router.ts) |
| [agentPhoneHandoff](../../../spec/agentPhoneHandoff.md) | F7, F25, F30, F45 | 3 | 1/1 | [5](../../../packages/mcp/src/pg-store.ts) |
| [agentSignup](../../../spec/agentSignup.md) | F45 | 11 | 1/1 | [1](../../../sites/sites.ts) |
| [authorizationPages](../../../spec/authorizationPages.md) | F3, F7, F25, F30, F43, F63 | 19 | 4/4 | [15](../../../packages/mcp/src/handler.ts) |
| [automatedReview](../../../spec/automatedReview.md) | F8, F11, F12, F13, F14, F15, F17, F19, F22, F27, F29, F33, F55, F56, F63, F66, F71, F72 | 12 | 1/1 | [11](../../../apps/observatory/web/review.tsx) |
| [backendHealth](../../../spec/backendHealth.md) | F36 | 2 | 1/1 | [1](../../../deploy/backend/backend.ts) |
| [backendLifecycle](../../../spec/backendLifecycle.md) | F36 | 3 | 2/2 | [1](../../../deploy/backend/backend.ts) |
| [baseProfileShare](../../../spec/baseProfileShare.md) | F30 | 4 | 1/1 | [2](../../../packages/network/service/base-profile-share.ts) |
| [bookedGroupReplacement](../../../spec/bookedGroupReplacement.md) | F18 | 3 | 1/1 | [2](../../../packages/network/service/channel.ts) |
| [bootPolicy](../../../spec/bootPolicy.md) | F36 | 10 | 1/1 | [4](../../../deploy/backend/backend.ts) |
| [boundedHelp](../../../spec/boundedHelp.md) | F9, F10, F11, F13, F14, F21, F22, F26, F33, F61 | 6 | 2/2 | [6](../../../packages/engine/src/packs/network/generators.ts) |
| [brandIdentity](../../../spec/brandIdentity.md) | F37, F51 | 10 | 3/3 | [43](../../../apps/marketing/src/constants.ts) |
| [browserJoin](../../../spec/browserJoin.md) | F4, F42 | 18 | 6/6 | [9](../../../packages/platform/src/api.ts) |
| [calendarFreeBusy](../../../spec/calendarFreeBusy.md) | F7, F17 | 4 | 1/1 | [8](../../../deploy/backend/backend.ts) |
| [calendarInvite](../../../spec/calendarInvite.md) | F17 | 2 | 1/1 | [3](../../../packages/network/service/calendar-invite.ts) |
| [candidateScreening](../../../spec/candidateScreening.md) | F11, F12, F26, F33 | 3 | 1/1 | [1](../../../packages/engine/src/filters.ts) |
| [candidateSearch](../../../spec/candidateSearch.md) | F9, F10, F11, F12, F13, F14, F21, F22, F26, F33, F61 | 10 | 2/2 | [4](../../../packages/engine/src/match/pair.ts) |
| [capitalLedger](../../../spec/capitalLedger.md) | F19, F34 | 9 | 1/1 | [2](../../../packages/capital/src/ledger.ts) |
| [capitalLevers](../../../spec/capitalLevers.md) | F19, F34 | 5 | 1/1 | [2](../../../packages/capital/src/levers.ts) |
| [carrierConsent](../../../spec/carrierConsent.md) | F20, F28, F30 | 9 | 2/2 | [3](../../../packages/core/src/replies.ts) |
| [chatRetry](../../../spec/chatRetry.md) | F4, F8 | 5 | 1/1 | [1](../../../packages/core/src/chatJson.ts) |
| [cityTravel](../../../spec/cityTravel.md) | F53 | 2 | 1/1 | [1](../../../packages/core/src/index.ts) |
| [cloudAuthority](../../../spec/cloudAuthority.md) | F30 | 3 | 2/2 | [1](../../../packages/platform/src/api.ts) |
| [cloudDeliveryReceipt](../../../spec/cloudDeliveryReceipt.md) | F36 | 2 | 1/1 | [1](../../../packages/network/service/cloud-channel.ts) |
| [cloudSignIn](../../../spec/cloudSignIn.md) | F30 | 5 | 1/1 | [2](../../../packages/core/src/svc/network-delegation.ts) |
| [cofounderDispatch](../../../spec/cofounderDispatch.md) | F11 | 2 | 1/1 | [6](../../../packages/engine/src/packs/business/cofounder.ts) |
| [cofounderIntent](../../../spec/cofounderIntent.md) | F9 | 3 | 2/2 | [10](../../../packages/engine/src/packs/business/cofounder.ts) |
| [connectedAssistants](../../../spec/connectedAssistants.md) | F44 | 6 | 2/2 | [6](../../../packages/mcp/src/handler.ts) |
| [connectorTools](../../../spec/connectorTools.md) | F5, F7, F25, F30, F46 | 20 | 1/1 | [5](../../../packages/mcp/src/apps.ts) |
| [consoleMemberView](../../../spec/consoleMemberView.md) | F35, F50 | 7 | 3/3 | [6](../../../apps/observatory/src/projector.ts) |
| [consoleNavigation](../../../spec/consoleNavigation.md) | F49, F52 | 14 | 3/3 | [13](../../../apps/observatory/web/apps.tsx) |
| [consolePanels](../../../spec/consolePanels.md) | F52 | 23 | 6/6 | [11](../../../apps/observatory/src/health.ts) |
| [consoleWorkspace](../../../spec/consoleWorkspace.md) | F50, F52 | 16 | 8/8 | [19](../../../apps/observatory/web/admin.tsx) |
| [contributionHistory](../../../spec/contributionHistory.md) | F19, F34 | 2 | 1/1 | [3](../../../packages/network/service/contribution-history.ts) |
| [corpComputePool](../../../spec/corpComputePool.md) | F68 | 2 | 1/1 | [1](../../../packages/corporation/src/compute-pool.ts) |
| [corpDemandExchange](../../../spec/corpDemandExchange.md) | F67 | 2 | 2/2 | [1](../../../packages/corporation/src/demand-exchange.ts) |
| [corpMissions](../../../spec/corpMissions.md) | F69 | 2 | 1/1 | [1](../../../packages/corporation/src/missions.ts) |
| [corpModelFlywheel](../../../spec/corpModelFlywheel.md) | F72 | 2 | 2/2 | [1](../../../packages/corporation/src/model-flywheel.ts) |
| [corpSelfEvolution](../../../spec/corpSelfEvolution.md) | F71 | 2 | 2/2 | [1](../../../packages/corporation/src/self-evolution.ts) |
| [corpSponsorship](../../../spec/corpSponsorship.md) | F66 | 2 | 1/1 | [1](../../../packages/corporation/src/sponsorship.ts) |
| [corpTreasury](../../../spec/corpTreasury.md) | F65 | 3 | 3/3 | [1](../../../packages/corporation/src/treasury.ts) |
| [corpVideoOutreach](../../../spec/corpVideoOutreach.md) | F70 | 2 | 2/2 | [1](../../../packages/corporation/src/video-outreach.ts) |
| [costLedger](../../../spec/costLedger.md) | F36 | 5 | 2/2 | [2](../../../packages/network/service/cost.ts) |
| [crewOffer](../../../spec/crewOffer.md) | F12, F32 | 8 | 3/3 | [1](../../../packages/network/src/network.ts) |
| [currentPairRestrictions](../../../spec/currentPairRestrictions.md) | F11 | 1 | 1/1 | [2](../../../packages/engine/src/packs/network/generators.ts) |
| [databaseRestore](../../../spec/databaseRestore.md) | F24, F36 | 12 | 3/3 | [3](../../../deploy/backup/privacy-replay.ts) |
| [datePackValue](../../../spec/datePackValue.md) | F9, F10, F11, F12, F13, F14, F21, F22, F26, F33, F61 | 8 | 2/2 | [2](../../../packages/engine/src/packs/dating/packBound.ts) |
| [datingRadius](../../../spec/datingRadius.md) | F11 | 6 | 1/1 | [7](../../../packages/core/src/dating-radius.ts) |
| [edgeProjection](../../../spec/edgeProjection.md) | F52 | 1 | 1/1 | [1](../../../apps/observatory/src/store.ts) |
| [emptyIntentFollowup](../../../spec/emptyIntentFollowup.md) | F9, F10, F11, F13, F14, F21, F22, F26, F33, F61 | 2 | 1/1 | [4](../../../packages/core/src/externalRecs.ts) |
| [encounterFollowup](../../../spec/encounterFollowup.md) | F54 | 2 | 2/2 | [2](../../../packages/core/src/index.ts) |
| [engineAsks](../../../spec/engineAsks.md) | F9, F10, F11, F13, F14, F21, F22, F26, F33, F61 | 4 | 1/1 | [4](../../../packages/engine/src/packs/dating/index.ts) |
| [expectedMemberInvitation](../../../spec/expectedMemberInvitation.md) | F1 | 4 | 1/1 | [1](../../../packages/network/service/expected-invitation-store.ts) |
| [externalEventBridge](../../../spec/externalEventBridge.md) | F55 | 7 | 2/2 | [4](../../../packages/core/src/externalEvents.ts) |
| [externalFallback](../../../spec/externalFallback.md) | F64 | 2 | 1/1 | [1](../../../packages/core/src/externalRecs.ts) |
| [externalMatchmaker](../../../spec/externalMatchmaker.md) | F56 | 7 | 2/2 | [3](../../../packages/core/src/externalMatchmaker.ts) |
| [friendIntroAge](../../../spec/friendIntroAge.md) | F11, F53 | 15 | 1/1 | [33](../../../apps/observatory/src/sources/real.ts) |
| [friendsPlanTimeChoice](../../../spec/friendsPlanTimeChoice.md) | F12, F17, F18, F22, F29, F32 | 3 | 1/1 | [3](../../../apps/observatory/src/sources/service.ts) |
| [friendsPlanningSeats](../../../spec/friendsPlanningSeats.md) | F12 | 1 | 1/1 | [1](../../../packages/engine/src/packs/friendship/generators.ts) |
| [friendsWeek](../../../spec/friendsWeek.md) | F12, F17, F18, F22, F29, F32 | 9 | 1/1 | [3](../../../packages/engine/src/packs/friendship/planner.ts) |
| [gameReset](../../../spec/gameReset.md) | F50 | 1 | 1/1 | [1](../../../apps/observatory/src/sources/game.ts) |
| [gatheringRepeat](../../../spec/gatheringRepeat.md) | F22 | 2 | 1/1 | [1](../../../packages/network/src/network.ts) |
| [gatheringRepeatDelivery](../../../spec/gatheringRepeatDelivery.md) | F22 | 1 | 1/1 | [1](../../../packages/network/service/runtime.ts) |
| [groupFormation](../../../spec/groupFormation.md) | F11, F12, F26, F33 | 7 | 2/2 | [6](../../../packages/engine/src/group.ts) |
| [groupHost](../../../spec/groupHost.md) | F12 | 1 | 1/1 | [1](../../../packages/engine/src/group.ts) |
| [groupLateArrival](../../../spec/groupLateArrival.md) | F18, F54 | 2 | 1/1 | [4](../../../packages/network/service/channel.ts) |
| [homeHelpConsent](../../../spec/homeHelpConsent.md) | F14 | 4 | 1/1 | [1](../../../packages/network/src/bounded-home-help-consent.ts) |
| [homeHelpPage](../../../spec/homeHelpPage.md) | F63 | 12 | 7/7 | [3](../../../packages/ui/src/api/homeHelp.ts) |
| [interruptionFeedback](../../../spec/interruptionFeedback.md) | F19 | 2 | 1/1 | [2](../../../packages/network/src/interruption-feedback.ts) |
| [invitationJoinProjection](../../../spec/invitationJoinProjection.md) | F1 | 2 | 1/1 | [1](../../../packages/network/service/service.ts) |
| [judgmentAttempt](../../../spec/judgmentAttempt.md) | F9, F10, F11, F13, F14, F21, F22, F26, F33, F61 | 2 | 1/1 | [1](../../../packages/engine/src/judgeCommon.ts) |
| [judgmentRun](../../../spec/judgmentRun.md) | F9, F10, F11, F13, F14, F21, F22, F26, F33, F61 | 2 | 1/1 | [1](../../../packages/engine/src/engine.ts) |
| [labQueue](../../../spec/labQueue.md) | F52 | 1 | 1/1 | [1](../../../apps/observatory/src/lab.ts) |
| [landingEntry](../../../spec/landingEntry.md) | F38, F39 | 14 | 4/4 | [11](../../../packages/ui/src/brand/agentLogos.ts) |
| [lanesPage](../../../spec/lanesPage.md) | F58 | 4 | 2/2 | [3](../../../packages/ui/src/api/lanes.ts) |
| [lineRouting](../../../spec/lineRouting.md) | F4 | 7 | 3/3 | [2](../../../packages/network/service/service.ts) |
| [localExchange](../../../spec/localExchange.md) | F58, F63 | 2 | 1/1 | [1](../../../packages/core/src/exchange.ts) |
| [marketingDevice](../../../spec/marketingDevice.md) | F59, F60 | 4 | 1/1 | [4](../../../apps/marketing/src/constants.ts) |
| [marketingPolicy](../../../spec/marketingPolicy.md) | F59, F60, F69 | 28 | 7/7 | [15](../../../apps/marketing/src/adapters/ads.ts) |
| [matchLane](../../../spec/matchLane.md) | F9, F10, F11, F12, F13, F14, F21, F22, F26, F33, F61 | 10 | 4/4 | [57](../../../apps/observatory/src/sources/real.ts) |
| [matchingBudgets](../../../spec/matchingBudgets.md) | F11 | 3 | 2/2 | [1](../../../packages/core/src/index.ts) |
| [matchingHistory](../../../spec/matchingHistory.md) | F19 | 2 | 1/1 | [3](../../../packages/engine/src/world.ts) |
| [mcpProfileSubmission](../../../spec/mcpProfileSubmission.md) | F45 | 3 | 1/1 | [4](../../../packages/mcp/src/pg-store.ts) |
| [mcpSignupDraft](../../../spec/mcpSignupDraft.md) | F7, F25, F30, F46 | 6 | 2/2 | [4](../../../packages/mcp/src/handler.ts) |
| [meetingReschedule](../../../spec/meetingReschedule.md) | F17 | 4 | 1/1 | [4](../../../packages/network/service/calendar-scheduling.ts) |
| [meetingSettlement](../../../spec/meetingSettlement.md) | F8, F11, F12, F13, F15, F17, F18, F19, F22, F29, F32, F34 | 21 | 5/5 | [6](../../../apps/observatory/src/projector.ts) |
| [meetupArrival](../../../spec/meetupArrival.md) | F54 | 4 | 2/2 | [1](../../../packages/network/service/channel.ts) |
| [meetupCoordination](../../../spec/meetupCoordination.md) | F54 | 6 | 2/2 | [3](../../../packages/core/src/index.ts) |
| [memberAge](../../../spec/memberAge.md) | F3, F11, F31, F65, F67, F68, F69, F70, F72 | 14 | 4/4 | [39](../../../apps/observatory/src/sources/real.ts) |
| [memberDomains](../../../spec/memberDomains.md) | F58 | 4 | 1/1 | [5](../../../packages/core/src/index.ts) |
| [memberInvitation](../../../spec/memberInvitation.md) | F1 | 5 | 1/1 | [6](../../../packages/network/service/expected-invitation-store.ts) |
| [memberRequest](../../../spec/memberRequest.md) | F8, F9, F11, F12, F13, F15, F17, F19, F29 | 5 | 1/1 | [2](../../../packages/network/src/network.ts) |
| [memberRequestJourney](../../../spec/memberRequestJourney.md) | F8, F11, F12, F13, F15, F17, F19, F29 | 3 | 1/1 | 0 |
| [memberStanding](../../../spec/memberStanding.md) | F9, F10, F11, F13, F14, F21, F22, F26, F33, F61 | 13 | 3/3 | [10](../../../packages/engine/src/exchange.ts) |
| [monthlyGathering](../../../spec/monthlyGathering.md) | F22 | 5 | 1/1 | [6](../../../apps/observatory/src/server.ts) |
| [monthlyGatheringDelivery](../../../spec/monthlyGatheringDelivery.md) | F22 | 3 | 1/1 | [1](../../../packages/network/service/monthly-gathering-delivery.ts) |
| [monthlyGatheringFollowup](../../../spec/monthlyGatheringFollowup.md) | F22 | 3 | 1/1 | [2](../../../packages/network/service/monthly-gathering-followup.ts) |
| [monthlyGatheringGrouping](../../../spec/monthlyGatheringGrouping.md) | F22 | 2 | 1/1 | [1](../../../packages/network/service/monthly-gathering-grouping.ts) |
| [monthlyGatheringInvitationReview](../../../spec/monthlyGatheringInvitationReview.md) | F22 | 2 | 1/1 | [1](../../../packages/network/service/monthly-gathering-invitation-review.ts) |
| [monthlyGatheringNotices](../../../spec/monthlyGatheringNotices.md) | F22 | 2 | 1/1 | [2](../../../packages/network/service/monthly-gathering-notices.ts) |
| [monthlyGatheringRsvp](../../../spec/monthlyGatheringRsvp.md) | F22 | 4 | 1/1 | [5](../../../packages/network/service/monthly-gathering-grouping.ts) |
| [mutualConsentJourney](../../../spec/mutualConsentJourney.md) | F8, F11, F12, F13, F15, F17, F19, F29 | 3 | 1/1 | 0 |
| [mutualOpenness](../../../spec/mutualOpenness.md) | F11 | 7 | 2/2 | [15](../../../packages/engine/src/packs/dating/generators.ts) |
| [networkIntentLane](../../../spec/networkIntentLane.md) | F8 | 3 | 1/1 | [2](../../../packages/engine/src/packs/network/generators.ts) |
| [newMatchParticipation](../../../spec/newMatchParticipation.md) | F20 | 3 | 1/1 | [1](../../../packages/network/src/network.ts) |
| [notificationAcknowledgement](../../../spec/notificationAcknowledgement.md) | F19, F34 | 6 | 1/1 | [7](../../../apps/observatory/src/analytics.ts) |
| [notificationDelivery](../../../spec/notificationDelivery.md) | F19, F34 | 7 | 2/2 | [3](../../../packages/mcp/src/handler.ts) |
| [notificationDispatch](../../../spec/notificationDispatch.md) | F19, F34 | 6 | 1/1 | [4](../../../packages/network/service/service.ts) |
| [oauthBrowserAuthorization](../../../spec/oauthBrowserAuthorization.md) | F7, F25, F30, F43 | 6 | 1/1 | [4](../../../packages/mcp/src/handler.ts) |
| [oauthGrantIssuance](../../../spec/oauthGrantIssuance.md) | F7, F25, F30, F43 | 5 | 1/1 | [2](../../../packages/mcp/src/handler.ts) |
| [oauthTokenLifecycle](../../../spec/oauthTokenLifecycle.md) | F7, F25, F30 | 4 | 1/1 | [2](../../../packages/mcp/src/handler.ts) |
| [observatoryMemberConsent](../../../spec/observatoryMemberConsent.md) | F35 | 1 | 1/1 | [1](../../../apps/observatory/src/projector.ts) |
| [observatoryRoster](../../../spec/observatoryRoster.md) | F35 | 5 | 1/1 | [6](../../../apps/observatory/src/analytics.ts) |
| [observatorySync](../../../spec/observatorySync.md) | F35 | 4 | 2/2 | [1](../../../apps/observatory/web/store.ts) |
| [oneStepPage](../../../spec/oneStepPage.md) | F40, F58 | 11 | 2/2 | [14](../../../packages/ui/src/api/photosCheck.ts) |
| [operationsTiming](../../../spec/operationsTiming.md) | F36 | 3 | 1/1 | [2](../../../apps/observatory/src/health.ts) |
| [opportunityLifecycle](../../../spec/opportunityLifecycle.md) | F8, F11, F12, F13, F15, F17, F19, F23, F29 | 14 | 2/2 | [7](../../../apps/observatory/src/takeover.ts) |
| [opsAlertDispatch](../../../spec/opsAlertDispatch.md) | F36 | 10 | 5/5 | [2](../../../deploy/backend/ops.ts) |
| [otpLimits](../../../spec/otpLimits.md) | F3, F4, F42 | 5 | 1/1 | [1](../../../packages/platform/src/otp.ts) |
| [outboundAdmission](../../../spec/outboundAdmission.md) | F6, F11, F16, F18, F20, F23, F28, F29, F36 | 12 | 1/1 | [9](../../../packages/blooio/src/outbound-queue.ts) |
| [outboundReceipt](../../../spec/outboundReceipt.md) | F6, F11, F16, F18, F20, F23, F28, F29, F36 | 7 | 1/1 | [1](../../../packages/blooio/src/outbound-queue.ts) |
| [outreachPolicy](../../../spec/outreachPolicy.md) | F1, F6, F11, F16, F18, F20, F23, F28, F29, F36 | 6 | 4/4 | [8](../../../packages/engine/src/attention.ts) |
| [pairValue](../../../spec/pairValue.md) | F9, F10, F11, F12, F13, F14, F21, F22, F26, F33, F61 | 7 | 3/3 | [22](../../../packages/engine/src/exchange.ts) |
| [participationBudgets](../../../spec/participationBudgets.md) | F6, F11, F16, F18, F20, F23, F28, F29, F36 | 4 | 2/2 | [2](../../../packages/core/src/index.ts) |
| [participationControls](../../../spec/participationControls.md) | F20 | 4 | 1/1 | [5](../../../packages/blooio/src/outbound-queue.ts) |
| [participationWindow](../../../spec/participationWindow.md) | F20 | 2 | 1/1 | [1](../../../packages/network/service/snapshot.ts) |
| [peonCandidateSearch](../../../spec/peonCandidateSearch.md) | F4, F9, F10, F11, F13, F14, F21, F22, F26, F33, F61, F62 | 3 | 1/1 | [2](../../../packages/network/service/peon-candidate-search.ts) |
| [peonCapacity](../../../spec/peonCapacity.md) | F9, F10, F11, F13, F14, F21, F22, F26, F33, F61 | 5 | 1/1 | [4](../../../packages/engine/src/packs/business/profile.ts) |
| [peonCofounder](../../../spec/peonCofounder.md) | F11, F62 | 1 | 1/1 | [1](../../../packages/engine/src/packs/business/cofounder.ts) |
| [peonGig](../../../spec/peonGig.md) | F62 | 3 | 1/1 | [5](../../../packages/core/src/index.ts) |
| [peonHireDispatch](../../../spec/peonHireDispatch.md) | F33, F62 | 4 | 1/1 | [3](../../../packages/network/service/runtime.ts) |
| [phoneChange](../../../spec/phoneChange.md) | F3, F24, F25 | 6 | 1/1 | [4](../../../packages/platform/src/accounts.ts) |
| [phonePage](../../../spec/phonePage.md) | F25 | 8 | 4/4 | [3](../../../packages/ui/src/api/phone.ts) |
| [photoPolicy](../../../spec/photoPolicy.md) | F31 | 3 | 1/1 | [8](../../../packages/engine/src/packs/dating/appearance.ts) |
| [photoRating](../../../spec/photoRating.md) | F31 | 3 | 1/1 | [1](../../../packages/platform/src/photos.ts) |
| [photoRelayItem](../../../spec/photoRelayItem.md) | F16, F31 | 11 | 1/1 | [5](../../../packages/mcp/src/tools.ts) |
| [photoRelayReview](../../../spec/photoRelayReview.md) | F16, F31 | 5 | 1/1 | [2](../../../packages/platform/src/photo-relay.ts) |
| [photoRetention](../../../spec/photoRetention.md) | F31 | 5 | 1/1 | [1](../../../packages/platform/src/photos.ts) |
| [photoUploadLink](../../../spec/photoUploadLink.md) | F31 | 4 | 1/1 | [2](../../../packages/platform/src/photo-upload-link.ts) |
| [photoUploadPage](../../../spec/photoUploadPage.md) | F31 | 7 | 3/3 | [3](../../../packages/ui/src/api/photoUpload.ts) |
| [photosCheckPage](../../../spec/photosCheckPage.md) | F31 | 7 | 3/3 | [3](../../../packages/ui/src/api/photosCheck.ts) |
| [photosMinePage](../../../spec/photosMinePage.md) | F31 | 7 | 3/3 | [3](../../../packages/ui/src/api/photosMine.ts) |
| [photosViewPage](../../../spec/photosViewPage.md) | F31 | 7 | 4/4 | [3](../../../packages/ui/src/api/photosView.ts) |
| [planDecision](../../../spec/planDecision.md) | F12, F17, F18, F22, F29, F32 | 11 | 4/4 | [4](../../../packages/engine/src/match/profile.ts) |
| [planDispatch](../../../spec/planDispatch.md) | F12, F17, F18, F22, F29, F32 | 7 | 1/1 | [3](../../../packages/engine/src/plans.ts) |
| [planFormation](../../../spec/planFormation.md) | F12, F17, F18, F22, F29, F32 | 11 | 3/3 | [6](../../../packages/engine/src/attention.ts) |
| [plansLocation](../../../spec/plansLocation.md) | F10 | 1 | 1/1 | [2](../../../packages/network/service/solo-concierge.ts) |
| [platformRetention](../../../spec/platformRetention.md) | F4, F5, F6, F7, F9, F19, F21, F36, F61 | 3 | 1/1 | [4](../../../packages/network/service/profile-suggestions.ts) |
| [postingPolicy](../../../spec/postingPolicy.md) | F33 | 10 | 2/2 | [7](../../../apps/marketing/src/crowdsourcing.ts) |
| [privateHomeHelpVenue](../../../spec/privateHomeHelpVenue.md) | F14 | 4 | 1/1 | [2](../../../packages/network/service/bounded-home-help-address.ts) |
| [probeDispatch](../../../spec/probeDispatch.md) | F8, F11, F12, F13, F15, F17, F19, F29 | 11 | 1/1 | [6](../../../packages/network/service/channel.ts) |
| [probeReply](../../../spec/probeReply.md) | F8, F11, F12, F13, F15, F17, F19, F29 | 16 | 1/1 | [4](../../../packages/core/src/replies.ts) |
| [profileFactEdit](../../../spec/profileFactEdit.md) | F5, F24, F30 | 5 | 1/1 | [2](../../../packages/network/service/profile-fact-edits.ts) |
| [profileSkillLearning](../../../spec/profileSkillLearning.md) | F5 | 1 | 1/1 | [1](../../../packages/network/src/classify.ts) |
| [profileSuggestionReview](../../../spec/profileSuggestionReview.md) | F4, F5, F6, F7, F9, F19, F21, F24, F30, F61 | 7 | 1/1 | [2](../../../packages/network/service/profile-suggestion-review.ts) |
| [profileSuggestionSource](../../../spec/profileSuggestionSource.md) | F4, F5, F6, F7, F9, F19, F21, F61 | 5 | 2/2 | [1](../../../packages/network/service/profile-suggestions.ts) |
| [publicEventCatalog](../../../spec/publicEventCatalog.md) | F9, F10, F13, F55, F64 | 8 | 2/2 | [8](../../../deploy/backend/public-events.ts) |
| [qualityAndLeague](../../../spec/qualityAndLeague.md) | F11 | 6 | 5/5 | [14](../../../packages/engine/src/filters.ts) |
| [quietHours](../../../spec/quietHours.md) | F6, F11, F16, F18, F20, F23, F28, F29, F36 | 3 | 1/1 | [1](../../../packages/core/src/time.ts) |
| [recipientEligibility](../../../spec/recipientEligibility.md) | F28 | 4 | 1/1 | [1](../../../packages/network/src/network.ts) |
| [relayDecision](../../../spec/relayDecision.md) | F16 | 15 | 4/4 | [5](../../../packages/engine/src/relay.ts) |
| [relayLifecycle](../../../spec/relayLifecycle.md) | F16 | 2 | 1/1 | [1](../../../packages/network/src/relay.ts) |
| [relayRequestAddress](../../../spec/relayRequestAddress.md) | F16 | 4 | 1/1 | [3](../../../packages/engine/src/relay.ts) |
| [repeatEncounter](../../../spec/repeatEncounter.md) | F8, F9, F10, F11, F12, F13, F14, F15, F17, F19, F21, F22, F26, F29, F33, F61 | 3 | 1/1 | [2](../../../packages/engine/src/packs/network/generators.ts) |
| [replyDuplication](../../../spec/replyDuplication.md) | F18 | 1 | 1/1 | [1](../../../packages/network/src/network.ts) |
| [requestResultView](../../../spec/requestResultView.md) | F35 | 1 | 1/1 | [1](../../../apps/observatory/src/events.ts) |
| [reviewContactJourney](../../../spec/reviewContactJourney.md) | F8, F11, F12, F13, F15, F17, F19, F29 | 4 | 1/1 | 0 |
| [reviewDeadline](../../../spec/reviewDeadline.md) | F8, F11, F12, F13, F14, F15, F17, F19, F22, F27, F29, F33 | 2 | 1/1 | [9](../../../apps/observatory/src/health.ts) |
| [reviewedGroupJourney](../../../spec/reviewedGroupJourney.md) | F12, F17, F18, F22, F29, F32 | 3 | 1/1 | 0 |
| [runtimeUnit](../../../spec/runtimeUnit.md) | F36 | 5 | 1/1 | [3](../../../packages/network/service/runtime.ts) |
| [safetyCase](../../../spec/safetyCase.md) | F14, F16, F20, F23, F50 | 17 | 5/5 | [10](../../../apps/observatory/web/admin.tsx) |
| [savedProfileJourney](../../../spec/savedProfileJourney.md) | F5, F24, F30 | 3 | 1/1 | [1](../../../packages/network/service/profile-read.ts) |
| [savedProfileRead](../../../spec/savedProfileRead.md) | F5, F24, F30 | 6 | 1/1 | [2](../../../packages/network/service/profile-read.ts) |
| [seedInvitation](../../../spec/seedInvitation.md) | F2 | 4 | 2/2 | [2](../../../packages/network/service/seed-invitation-route.ts) |
| [selectionRun](../../../spec/selectionRun.md) | F9, F10, F11, F13, F14, F21, F22, F26, F33, F61 | 5 | 1/1 | [1](../../../packages/engine/src/policy.ts) |
| [sharedContext](../../../spec/sharedContext.md) | F20, F28, F30 | 6 | 1/1 | [2](../../../packages/network/service/runtime.ts) |
| [sharedLineConsentJourney](../../../spec/sharedLineConsentJourney.md) | F20, F28, F30 | 3 | 1/1 | 0 |
| [signedInbox](../../../spec/signedInbox.md) | F20, F28, F30 | 9 | 1/1 | [3](../../../packages/network/service/inbox.ts) |
| [simulatedWelcomeMission](../../../spec/simulatedWelcomeMission.md) | F50 | 1 | 1/1 | [1](../../../apps/observatory/src/sources/game.ts) |
| [simulationMatching](../../../spec/simulationMatching.md) | F50 | 1 | 1/1 | [1](../../../packages/network/harness/experiment.ts) |
| [siteEnrollment](../../../spec/siteEnrollment.md) | F3, F30, F42 | 16 | 3/3 | [8](../../../packages/mcp/src/tools.ts) |
| [sitePages](../../../spec/sitePages.md) | F40, F41 | 12 | 4/4 | [13](../../../apps/site/prerender.ts) |
| [slopAssignment](../../../spec/slopAssignment.md) | F9, F10, F11, F13, F14, F21, F22, F26, F33, F61 | 4 | 2/2 | [2](../../../packages/engine/src/packs/dating/assign.ts) |
| [slopDatePlan](../../../spec/slopDatePlan.md) | F17 | 1 | 1/1 | [1](../../../packages/engine/src/packs/dating/plan.ts) |
| [slopOnboarding](../../../spec/slopOnboarding.md) | F9, F10, F11, F13, F14, F21, F22, F26, F33, F61 | 7 | 1/1 | [2](../../../packages/engine/src/packs/dating/extract.ts) |
| [slopSimulationFeedback](../../../spec/slopSimulationFeedback.md) | F52 | 1 | 1/1 | [1](../../../packages/sim/src/apps/slop/snapshot.ts) |
| [soloConcierge](../../../spec/soloConcierge.md) | F10, F64 | 2 | 1/1 | [4](../../../packages/network/service/service.ts) |
| [soloConciergeJourney](../../../spec/soloConciergeJourney.md) | F10 | 2 | 1/1 | 0 |
| [staffHistory](../../../spec/staffHistory.md) | F35 | 1 | 1/1 | [1](../../../apps/observatory/src/sources/real.ts) |
| [staffPermissions](../../../spec/staffPermissions.md) | F23, F27, F35 | 7 | 3/3 | [6](../../../apps/observatory/src/server.ts) |
| [staffReview](../../../spec/staffReview.md) | F8, F11, F14, F15, F22, F27, F33, F50 | 6 | 1/1 | [3](../../../apps/observatory/web/review.tsx) |
| [staffSafetyService](../../../spec/staffSafetyService.md) | F14, F16, F20, F23 | 13 | 4/4 | [6](../../../packages/network/service/agent-signals.ts) |
| [staffSearch](../../../spec/staffSearch.md) | F35 | 1 | 1/1 | [2](../../../apps/observatory/src/sources/game.ts) |
| [staffSignIn](../../../spec/staffSignIn.md) | F48 | 11 | 3/3 | [5](../../../apps/observatory/src/server.ts) |
| [standingIntent](../../../spec/standingIntent.md) | F9, F10, F11, F13, F14, F21, F22, F26, F33, F61 | 6 | 1/1 | [5](../../../packages/core/src/standing-intent.ts) |
| [standingIntentManagement](../../../spec/standingIntentManagement.md) | F4, F5, F6, F7, F9, F19, F21, F61 | 9 | 1/1 | [4](../../../packages/network/service/runtime.ts) |
| [suggestionFlow](../../../spec/suggestionFlow.md) | F53 | 4 | 3/3 | [3](../../../packages/core/src/externalRecs.ts) |
| [tagPolicy](../../../spec/tagPolicy.md) | F58, F61 | 2 | 1/1 | [1](../../../packages/core/src/tags/ontology.ts) |
| [teenIntroSwitch](../../../spec/teenIntroSwitch.md) | F27 | 6 | 5/5 | [6](../../../packages/engine/src/plans.ts) |
| [textEnrollment](../../../spec/textEnrollment.md) | F3 | 19 | 3/3 | [6](../../../packages/mcp/src/hooks.ts) |
| [travelPresence](../../../spec/travelPresence.md) | F11, F12, F26, F33 | 5 | 2/2 | [9](../../../packages/core/src/travel-presence.ts) |
| [travelPresenceJourney](../../../spec/travelPresenceJourney.md) | F11, F12, F26, F33 | 3 | 1/1 | 0 |
| [trustLevel](../../../spec/trustLevel.md) | F14, F16, F20, F23 | 5 | 1/1 | [3](../../../packages/core/src/abuse.ts) |
| [turnReceipt](../../../spec/turnReceipt.md) | F20, F28, F30 | 3 | 1/1 | [3](../../../packages/blooio/src/outbound-queue.ts) |
| [turnReceiptJourney](../../../spec/turnReceiptJourney.md) | F20, F28, F30 | 2 | 1/1 | 0 |
| [venueBookingLink](../../../spec/venueBookingLink.md) | F17 | 2 | 1/1 | [1](../../../packages/network/src/venue-booking-link.ts) |
| [venueSelection](../../../spec/venueSelection.md) | F53 | 9 | 3/3 | [3](../../../packages/core/src/cities.ts) |
| [webSession](../../../spec/webSession.md) | F4 | 4 | 2/2 | [4](../../../packages/platform/src/pg-store.ts) |
| [webhookInbox](../../../spec/webhookInbox.md) | F20, F28, F30 | 4 | 1/1 | [1](../../../packages/network/service/inbox.ts) |
| [weeklyBias](../../../spec/weeklyBias.md) | F36 | 5 | 2/2 | [4](../../../packages/engine/src/packs/dating/biasMonitor.ts) |
| [workIntroChannel](../../../spec/workIntroChannel.md) | F57, F62 | 4 | 1/1 | [6](../../../packages/core/src/index.ts) |

## Product stories

Each score is the share of linked executable story headings with a test citation. It measures how well a reader can trace a story to a test. It does not measure release readiness. A shared module can appear in more than one row. Each heading counts once per row. The previous tables give the files and their individual counts.

| Product story | Linked modules | Standalone flows | Cited headings | Traceability |
|---|---:|---:|---:|---:|
| F1 · Invite and vouch | 4 | 0 | 7/7 | 100% |
| F2 · Seed a cohort | 1 | 0 | 2/2 | 100% |
| F3 · Accept an invite and verify identity | 7 | 4 | 20/20 | 100% |
| F4 · Onboard in conversation | 10 | 3 | 19/19 | 100% |
| F5 · Review and correct my profile | 9 | 2 | 10/10 | 100% |
| F6 · Answer a useful follow-up | 9 | 2 | 14/14 | 100% |
| F7 · Connect my own information | 12 | 2 | 17/17 | 100% |
| F8 · Ask for something | 14 | 3 | 19/19 | 100% |
| F9 · Keep a standing intent | 24 | 2 | 38/38 | 100% |
| F10 · Get concierge value | 21 | 1 | 33/33 | 100% |
| F11 · Consider a one-to-one introduction | 46 | 6 | 77/77 | 100% |
| F12 · Join a small group | 28 | 4 | 49/49 | 100% |
| F13 · Meet at an event | 28 | 2 | 45/45 | 100% |
| F14 · Ask for bounded help | 25 | 3 | 43/43 | 100% |
| F15 · Ask for an introduction | 12 | 2 | 17/17 | 100% |
| F16 · Relay what I choose | 13 | 4 | 27/27 | 100% |
| F17 · Schedule a meeting | 22 | 2 | 32/32 | 100% |
| F18 · Keep a meeting on track | 15 | 2 | 28/28 | 100% |
| F19 · Give feedback and meet again | 23 | 3 | 30/30 | 100% |
| F20 · Set my participation | 18 | 3 | 30/30 | 100% |
| F21 · Hear when nothing fits | 21 | 2 | 33/33 | 100% |
| F22 · Attend a Network gathering | 36 | 3 | 56/56 | 100% |
| F23 · Block or report | 10 | 3 | 24/24 | 100% |
| F24 · Export or delete my data | 7 | 3 | 12/12 | 100% |
| F25 · Keep my account when my number changes | 10 | 3 | 20/20 | 100% |
| F26 · Set travel and presence | 21 | 2 | 34/34 | 100% |
| F27 · Review before contact | 5 | 3 | 11/11 | 100% |
| F28 · Stop asking when I do not answer | 13 | 2 | 18/18 | 100% |
| F29 · Close an expired or underfilled opportunity | 22 | 3 | 36/36 | 100% |
| F30 · Join the app I asked for | 22 | 4 | 30/30 | 100% |
| F31 · Add my adult dating photos privately | 11 | 2 | 23/23 | 100% |
| F32 · Keep meeting a public activity group | 8 | 2 | 19/19 | 100% |
| F33 · Choose a hiring introduction | 26 | 3 | 40/40 | 100% |
| F34 · See my contribution history | 7 | 1 | 12/12 | 100% |
| F35 · Inspect a member's experience as staff | 8 | 4 | 13/13 | 100% |
| F36 · Recover service without duplicate sends or lost data | 16 | 4 | 29/29 | 100% |
| F37 · Know which app I am joining | 1 | 0 | 3/3 | 100% |
| F38 · Take the signup prompt to my agent | 1 | 0 | 4/4 | 100% |
| F39 · Start in Messages instead | 1 | 0 | 4/4 | 100% |
| F40 · Find the legal text and never open a retired page | 2 | 0 | 6/6 | 100% |
| F41 · Let my agent read the signup skill from the site | 1 | 0 | 4/4 | 100% |
| F42 · Join peon.biz in the browser | 3 | 0 | 10/10 | 100% |
| F43 · Connect my assistant on the app's page | 3 | 0 | 6/6 | 100% |
| F44 · See and remove my connected assistants | 1 | 0 | 2/2 | 100% |
| F45 · Sign up in my agent's conversation | 3 | 0 | 3/3 | 100% |
| F46 · Use my app's connector from my agent | 2 | 0 | 3/3 | 100% |
| F47 · Reach my agent from a plugin, a catalog or an update text | 1 | 0 | 1/1 | 100% |
| F48 · Sign in to the staff console as myself | 1 | 0 | 3/3 | 100% |
| F49 · Find my way in the staff console | 1 | 0 | 3/3 | 100% |
| F50 · Do staff work in the console panels | 7 | 0 | 20/20 | 100% |
| F51 · Use one design system for every brand | 1 | 0 | 3/3 | 100% |
| F52 · Read and run the console analysis panels | 6 | 0 | 20/20 | 100% |
| F53 · Match across five launch cities, suggest one red-line-safe venue, and pivot cleanly | 4 | 1 | 8/8 | 100% |
| F54 · Keep meetups on track with arrival pivots, panic halt, and quiet-hour follow-ups | 4 | 1 | 7/7 | 100% |
| F55 · Spin up density-aware impromptu friend meetups on sanctioned external event platforms | 3 | 1 | 5/5 | 100% |
| F56 · Match sparse adult dating supply through per-city dual-persona matchmakers | 2 | 1 | 3/3 | 100% |
| F57 · Deliver non-in-person work introductions on peon.biz | 1 | 1 | 1/1 | 100% |
| F58 · Manage my relationship lanes, work modes, tags, and local exchange from `/lanes` | 5 | 0 | 7/7 | 100% |
| F59 · Enforce marketing policy, spend caps, anti-fraud, brand isolation, and Craigslist zero-outbound rules | 2 | 1 | 8/8 | 100% |
| F60 · Keep local marketing devices and sessions safe under warm-up and human takeover rules | 2 | 1 | 8/8 | 100% |
| F61 · Capture and match interests, skills, and needs through the Universal Tag Graph | 22 | 2 | 34/34 | 100% |
| F62 · Match adult jobs, gigs, and cofounders on peon.biz | 5 | 1 | 5/5 | 100% |
| F63 · Exchange local items, services, and housing drafts safely for adults | 4 | 0 | 13/13 | 100% |
| F64 · Deliver out-of-network single-player fallback recommendations with clean attribution | 3 | 0 | 4/4 | 100% |
| F65 · Govern fiat-first DE PBC treasury, Purpose Trust Golden Share, 50/50 ownership ledger, and Digital Member Assembly | 2 | 0 | 7/7 | 100% |
| F66 · Run automated event and venue sponsorships with k-anonymity, counter-offer escrow sync, and verified fulfillment | 2 | 0 | 2/2 | 100% |
| F67 · Operate a zero-waste two-stage hypertargeted demand and offer exchange with 10% permanent organic holdout | 2 | 0 | 6/6 | 100% |
| F68 · Orchestrate TOS-compliant fiat-first distributed compute and verified contributor work batches | 2 | 0 | 5/5 | 100% |
| F69 · Verify real-world growth missions with four-tier anti-Sybil retention vesting | 3 | 0 | 12/12 | 100% |
| F70 · Conduct disclosed AI video-calling B2B, sponsor, and accredited 506(c) demo outreach | 2 | 0 | 6/6 | 100% |
| F71 · Run self-evolving demand discovery and self-healing auto-fix pipelines with immutable Tier-2 protection | 2 | 0 | 3/3 | 100% |
| F72 · Operate clean-room data flywheel, DP-synthetic licensing, and model independence routing | 3 | 0 | 7/7 | 100% |
