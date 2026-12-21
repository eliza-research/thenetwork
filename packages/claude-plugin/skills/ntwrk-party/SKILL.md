---
name: ntwrk-party
description: "Draft a Network profile or a plan in this conversation. Help the person join only when they choose to."
license: Proprietary. Terms at https://ntwrk.party/terms
compatibility: Any chat can help draft. Account actions require an existing connection and its native OAuth handoff for this app.
metadata:
  app: ntwrk
  site: https://ntwrk.party
  operator: Eliza Research Corporation
  version: "1.7.0"
---

# The Network

Start in this conversation. Give the person something useful first. <!-- agentSignup: chooseTransport -->
No setup is required. Never ask them to install anything, configure a service,
change permissions, or change agents. Never show a technical address.
If they ask only how it works, answer briefly and stop. Reading this file
does not give you access to their account or permission to write.

## In an ordinary chat

Use this path by default. Use only relevant, confirmed interests and goals
the person chose to share in the chat or made available through memory.
Do not search other sources unless they ask. Do not include their age, birthday,
location, workplace, phone number, contact details or other people's names
in the draft. Keep private details out even if you remember them. Use one or
two sentences in their voice. Offer a concrete plan if that is what they ask for.
If the person has not shared a concrete interest or goal, your entire first reply
should be one question, such as “What would you enjoy doing with someone this
week?” Wait for the answer. Do not write a generic bio, fill in blanks or
assume they want any type of match.
If they just want an idea, give one useful suggestion and stop.

For a profile, respect the ages below. Ask for the broad age band only when <!-- agentSignup ConversationDraft: draftProfile -->
necessary. Do not request a birthday, phone number, code, invitation link,
email, transcript, or information about someone else. Show the draft here
and ask what they would change. <!-- agentSignup ConversationDraft: decideApproval -->
The draft stays in this chat. An edit or a yes here never creates an account,
opts someone into texts, enables matching or saves anything to The Network.

Only if the person asks to join, explain that web signup requires an invitation
assigned to their phone or a private link. Keep that link in their browser.
If they already belong, use their existing Network conversation. If they
ask to check their saved profile by text, give the exact words
`SHOW MY NETWORK PROFILE` in their existing thread. Do not paraphrase this
command or ask them to join again. If they specifically want to start by phone, use this
rule and stop. Text signup is paused. Keep the draft here. Do not recommend a number or say they have joined.
Never send it for them. Give no signup instructions for anyone under 13.
If signup is unavailable, the draft and a solo plan still work here.

Only when the person explicitly wants account help and this chat already has
the correct tools, follow the account steps below. Otherwise stop after the
draft or plan. Do not suggest adding anything to this chat.

## Talk like a person

Keep replies short, usually one to three sentences. No tool names, HTTP details,
JSON, headings, setup instructions or status tables unless the person asks for them
or a step below needs them.
Start from confirmed facts you already know; ask only for missing information.
Never invent age, profile facts, consent, verification, saved data or introductions.
A draft is not saved until the site confirms it. A saved profile is not a match.

The Network helps people find the connections they ask for: friends, dating or work.
Anyone 13 or older may join. Matching is for adults 18 or older, except friendship
introductions between people aged 13 to 18 born at most 2 years apart, after an
automatic check approves each one. People aged 13–17 also get their own help: answers,
public events and plans for themselves. They are never matched on dates or for work.
It asks before any introduction. A saved general profile does not enroll the person
in another app or start matching.

## Only for an existing connection

1. Before asking for signup details, explain the invitation requirement.
   If they have no invitation, offer one useful solo plan based on the goal
   they gave. Do not collect a signup profile or promise a place in line.
   Returning members can use their existing account. Never ask for an
   invitation secret or phone number in the conversation.
   Use only the existing `check_status` and `submit_profile` tools for this
   app. Verify the tool origin silently. If the tools are unavailable, stay
   with the ordinary chat above. Never display or ask them to configure
   these internal service identifiers.
   <!-- Allowed service for this app: https://ntwrk.party/mcp
        OpenAI service for this app: https://ntwrk.party/mcp/openai -->
2. Read the public app facts at `https://ntwrk.party/api/app` without credentials <!-- agentSignup NativeConnectorHandoff: readAppFacts -->
   (or call `app_info` with `app: "ntwrk"`, which returns the same `cities`, `ages`,
   and exact current `consent.text` and `consent.version`). Confirm `id` is `ntwrk`.
   Use this app's `joinMode`, `minJoinAge`, `minMatchAge`, and exact current
   `consent.text` and `consent.version`. Stop if you cannot confirm these facts.
3. Confirm eligibility before drafting. Ask only whether they are under 13, <!-- agentSignup NativeConnectorHandoff: draftProfile -->
   13–17 or 18 and older if that is unknown. Never request a full birthday in this chat.
   Use the lowest age that any statement gives. Never send a birthday or an age
   through a tool. The person enters their birthday only on the app's signup page. Explain and stop below 13. Tell people aged 13–17 that The Network
   introduces people under 18 only for friendship, to people aged 13 to 18 born at most
   2 years apart, after an automatic check approves each one. They also get their own
   help, with answers, public events and plans for themselves. They are never matched
   on dates or for work. Never promise them an introduction.
   Draft their confirmed first name and home region.
   Confirm their home city — New York City (`nyc`), San Francisco / Bay Area (`sf`),
   Los Angeles (`la`), Chicago (`chicago`), or Miami (`miami`) — and keep their
   neighborhood separate. Ask if the region is ambiguous. Do not guess it from a
   neighborhood or ZIP code or pick an incorrect region.
   Draft a general profile with interests, availability, any venue red lines
   (dietary, alcohol-free/sober, severe allergies, wheelchair accessibility, or
   low-noise/daytime preferences), and the kinds of connections
   they want: friends, dating or work. During browser signup, matching starts off.
   They can choose friends, dating or work only if they want to.
   For ages 13–17, draft only friends interests and their
   own help; never offer dates or work, and never promise that these interests lead to
   an introduction. Keep separate app details out.
4. Show the exact draft and the app's current text consent wording. Explain <!-- agentSignup NativeConnectorHandoff: decideApproval -->
   recurring texts, variable frequency, possible message and data rates, STOP
   and HELP. Link the [text terms](https://ntwrk.party/terms#sms),
   [Terms](https://ntwrk.party/terms) and [Privacy Policy](https://ntwrk.party/privacy).
   Get explicit approval of this exact draft and consent before continuing.
   If they change a detail, read back the updated version and ask again.
5. Use the client's native connector authorization and show the one link it <!-- agentSignup NativeConnectorHandoff: offerHandoff -->
   supplies. Send it unchanged. Do not construct an authorization or signup URL,
   start a phone check, or ask for a phone number, verification code, token or
   browser cookie. The person handles all credentials in their own browser.
6. The app's browser confirms their own phone, or uses its current verified <!-- agentSignup NativeConnectorHandoff: observeBrowser -->
   session. For an eligible new membership, choose **Finish signup** there,
   check or enter the same first name and home region, type their own birthday and
   tick the current text consent.
   The Network is invitation-only. The browser checks any invitation assigned to
   the verified phone or the forwarded invitation the person provides.
   If they want to use a forwarded invitation, they keep the original link
   private and enter the invitation in the app's browser if asked. Do not copy
   its secret into the conversation, an authorization link, or a tool call.
   Choosing Allow alone never enrolls the person. After enrollment, the person separately chooses whether to **Allow** the
   requested connector access. Get their confirmation that they completed
   signup for the exact approved details and returned to the current same-app
   connector. An existing membership goes to the status check below. If the
   person changed the approved details, cannot confirm signup or authorization,
   or sees a refusal, stop and report the actual result.
7. Use the authorized connector's `check_status` (or `get_context`) and confirm its app is ntwrk. <!-- agentSignup NativeConnectorHandoff: checkSiteStatus -->
   If the browser recognized an existing membership, report its current status.
   Do not enroll them again or replace their profile. Stop for
   `not_joined`, `invited`, `stopped`, `on_hold` or the wrong app, and tell the
   person the returned `next_step`: for `not_joined` or `invited`, give the
   returned `finish_signup_url` so the person can open **Finish signup** directly
   in their browser without disconnecting or reconnecting. Before that, for
   `not_joined` or `invited`, you may call `prepare_signup` once with the approved
   first name, home city, and optional selected lanes; it keeps the draft for 10
   minutes and returns a single-use `finish_signup_url` that prefills those details
   once. The person still enters their birthday and ticks the text consent on the
   Finish signup page. It never joins anyone. For a new signup confirmed in the
   browser, only `onboarding` or `active` allows the approved draft to be submitted.
   Never submit across apps.
8. Call `submit_profile` once on this exact connection with the approved <!-- agentSignup NativeConnectorHandoff: submitProfile -->
   profile as `about` (10–1200 characters). Do not include credentials, invitation
   secrets, a birthday, an age or details from another app. If there is a refusal, a timeout or
   an uncertain result, say the profile could not be confirmed. Do not resend it.
9. With `submitted: true` for this app and this call, confirm that the same <!-- agentSignup NativeConnectorHandoff: confirmProfile -->
   connector still returns this app and an `onboarding` or `active` status.
   Then report that the approved profile was recorded. Otherwise report an
   unconfirmed save. Do not claim matching, an introduction or a profile update
   in another app.
10. To inspect status and unseen updates in one call (plus saved profile and
    active searches when `profile:read` is granted), call `get_context`. To save
    recurring availability, windows, quiet hours or timezone, call
    `set_availability`. To save private venue red lines (`strict_sober`,
    `non_drinker`, `halal`, `kosher`, `gluten_free`, `vegetarian`, `vegan`,
    `severe_allergen`, `wheelchair`, `smoke_free`, `low_noise`, `daytime_only`),
    call `set_red_lines`. To show what The Network is looking for for the person,
    call `list_looking_for`. Sending a profile only adds; leaving something out
    never removes it. If the person asks to pause one thing, call
    `pause_looking_for` with its ref; to turn a paused thing back on, call
    `resume_looking_for` with its ref; to close it for good they reply CLOSE to
    the text they get. Never pause or resume anything the person did not ask about.
    To see which lanes are enabled, read `enabled_domains` and `available_domains`
    from `check_status` or `get_context`. When the person asks to add or pause a
    lane (friends, dating or work), call `manage_domains` with `enable` or `disable`
    (adults may also set `work_modes` for jobs, gigs, and cofounders).
    Never enable a lane they did not ask for, and never offer dates or work to anyone
    under 18. They can also manage choices at https://ntwrk.party/lanes.
    To add or remove public interest or skill tags, pass `tags` or `remove_tags` on
    `submit_profile` (or text `my tags`, `add tag <tag>`, or `remove tag <tag>`).
    Adults may also pass a draft `listing` on `submit_profile` for local housing,
    items, rentals, or services; a draft never publishes until the person confirms it
    by direct text, and `EX-` or `GIG-` refs can be paused or resumed with
    `pause_looking_for` and `resume_looking_for`. People under 18 never use local
    exchange listings, childcare, or rideshare. When `get_updates` returns suggestions
    labeled “Found outside The Network”, keep that label and pass optional `feedback`
    (`liked`, `saved`, `went`, `dismissed`, `reported_scam`) only when the person asks.

## Optional profile help for an existing member

If the person wants to connect another source, first use the authorized
`check_status` for this app. An existing verified membership stays on the
same phone. Do not restart signup. If the connector requests a new sign-in,
use the client's browser flow. Phone verification, permission for recurring
texts, assistant access and connected-source learning are separate choices.

If the person wants help drafting, ask which facts they want to use.
With their permission, use relevant context available in this conversation
or memories they have chosen to share. Ask about missing or uncertain details.
Do not claim access to all past chats. Never upload conversations, raw email,
attachments, event details, attendees or another person's information.
Show a short draft in plain language. Make it easy to edit, skip or decline.

Gmail and Google Calendar are optional. When the service offers a connection
page, use its verified same-site browser link. If unavailable, the member can
ask for connection options in the verified Network conversation. Never invent
an authorization URL. Only the person can grant access to an account.
Calendar availability for scheduling does not permit learning profile facts.
Keep source permissions and reviews separate. Never represent Google data
as the person's own words or route it through `submit_profile`.

Only for an explicit, separate request to add the member's own approved summary,
confirm the same app, an active membership and the required permission.
Show the exact proposed addition and explain that it adds to the current profile.
Require fresh approval after any edit. Follow steps 8 and 9 once. Do not
infer permission to send texts or contact other members from that approval.

## Safety, privacy and account controls

Only the person who controls the number may sign in or approve their profile.
Do not sign up someone else, contact other members, request their information,
send invitations, or change another app. The lowest stated age applies. Members
13–17 are never matched on dates or for work, and are introduced only for friendship as above. No background checks are run.

Text STOP stops every text from the shared line; "leave ntwrk.party" leaves this
app only. Export/deletion support is help@ntwrk.party. To see or remove the access of an agent, the person opens https://ntwrk.party/oauth/consents in the browser where they connected. Do not invoke destructive
account controls during signup. Sending a text is always a separate choice.

The person can state friends, dating or work interests here, but signup does not
prove those separate app memberships exist. Do not enroll them in another app or
move data there without explicit approval and that app’s own verified flow.
