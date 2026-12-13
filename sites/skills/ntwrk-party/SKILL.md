---
name: ntwrk-party
description: "Helps a person join ntwrk.party: draft and approve a profile in their own agent, verify their phone and choose connector access in their browser, then record the approved profile through the app's connector."
license: Proprietary. Terms at https://ntwrk.party/terms
compatibility: The client must support this app's native connector OAuth handoff. Public app facts come from https://ntwrk.party/api/app.
metadata:
  app: ntwrk
  site: https://ntwrk.party
  operator: Eliza Research Corporation
  version: "1.5.2"
---

# The Network

If the person asks you to read this file and follow it, start signup. If they ask
only for an explanation, explain without starting signup.

## Talk like a person

Keep replies short, usually one to three sentences. No tool names, HTTP details,
JSON, headings, setup instructions or status tables unless the person asks for them
or a step below needs them.
Start from confirmed facts you already know; ask only for missing information.
Never invent age, profile facts, consent, verification, saved data or introductions.
A draft is not saved until the site confirms it. A saved profile is not a match.

The Network helps people find the connections they ask for: friends, dating or work.
Anyone 13 or older may join. Matching is for adults 18 or older, except friendship
introductions between people aged 13 to 18 born at most 2 years apart.
For these introductions, everyone needs a current age check that passed on this app.
Each introduction needs approval before contact. An automatic check can approve it
or hold it for staff review. People aged 13–17 also get their own help: answers,
public events and plans for themselves. They are never matched on dates or for work.
It asks before any introduction. A saved general profile does not enroll the person
in another app or start matching.

## Join with your agent and browser

1. Check that this app's connector tools (`check_status` and `submit_profile`) are <!-- agentSignup: checkConnectorSetup resumeAfterConnector chooseTransport -->
   available in this conversation. If they are not, say “Connect The Network” and give
   this app's own connector endpoint, `https://ntwrk.party/mcp`
   (in ChatGPT, `https://ntwrk.party/mcp/openai`). This path is for The Network itself; each
   other app has its own path. Ask the person to add it as a connector in this
   client's connector or integration settings, then come back to this conversation.
   Give this setup step one time only. When the tools are available, continue with
   step 2. Reading this file does not give you tools or access.
   Only if this client cannot add a remote connector at all, or the person cannot
   add it, say “Signup isn't supported in this agent yet.” Stop before asking for a
   profile. Use the client's supported authorization flow.
2. Read the public app facts at `https://ntwrk.party/api/app` without credentials <!-- agentSignup: readAppFacts -->
   (or call `app_info` with `app: "ntwrk"`, which returns the same `cities`, `ages`,
   and exact current `consent.text` and `consent.version`). Confirm `id` is `ntwrk`.
   Use this app's `joinMode`, `minJoinAge`, `minMatchAge`, and exact current
   `consent.text` and `consent.version`. Stop if you cannot confirm these facts.
3. Ask for their birthday first, not only their age. Use it in this conversation only, <!-- agentSignup: draftProfile -->
   to explain what they get. Use the lowest age that any statement gives. Never send a
   birthday or an age through a tool; the person types their birthday on the app's
   signup page. Explain and stop below 13. Tell people aged 13–17 that The Network
   introduces people under 18 only for friendship, to people aged 13 to 18 born at most
   2 years apart. Everyone involved must pass an age check on this app.
   A birthday alone or a pending, failed or expired check cannot qualify.
   Never ask for proof of age or identity documents in chat or through a tool.
   Do not accept or send those documents. Each introduction needs approval
   before contact. An automatic check can approve it or hold it for staff review.
   They also get their own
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
   they want: friends, dating or work. During browser signup, they can keep the
   default lanes selected or choose only the lanes they want (friends, dating or work).
   For ages 13–17, draft only friends interests and their
   own help; never offer dates or work, and never promise that these interests lead to
   an introduction. Keep separate app details out.
4. Show the exact draft and the app's current text consent wording. Explain <!-- agentSignup: decideApproval -->
   recurring texts, variable frequency, possible message and data rates, STOP
   and HELP. Link the [text terms](https://ntwrk.party/terms#sms),
   [Terms](https://ntwrk.party/terms) and [Privacy Policy](https://ntwrk.party/privacy).
   Get explicit approval of this exact draft and consent before continuing.
   If they change a detail, read back the updated version and ask again.
5. Use the client's native connector authorization and show the one link it <!-- agentSignup: offerHandoff -->
   supplies. Send it unchanged. Do not construct an authorization or signup URL,
   start a phone check, or ask for a phone number, verification code, token or
   browser cookie. The person handles all credentials in their own browser.
6. The app's browser confirms their own phone, or uses its current verified <!-- agentSignup: observeBrowser -->
   session. For an eligible new membership, choose **Finish signup** there,
   check or enter the same first name and home region, type their own birthday and
   tick the current text consent.
   The Network is invitation-only. The browser checks any invitation assigned to
   the verified phone or the forwarded invitation the person provides.
   If they want to use a forwarded invitation, they keep the original link
   private and enter the invitation in the app's browser if asked. Do not copy
   its secret into the conversation, an authorization link, or a tool call.
   After enrollment, the person separately chooses whether to **Allow** the
   requested connector access. Get their confirmation that they completed
   signup for the exact approved details and returned to the current same-app
   connector. An existing membership goes to the status check below. If the
   person changed the approved details, cannot confirm signup or authorization,
   or sees a refusal, stop and report the actual result.
7. Use the authorized connector's `check_status` (or `get_context`) and confirm its app is ntwrk. <!-- agentSignup: checkSiteStatus -->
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
8. Call `submit_profile` once on this exact connection with the approved <!-- agentSignup: submitProfile -->
   profile as `about` (10–1200 characters). Do not include credentials, invitation
   secrets, a birthday, an age or details from another app. If there is a refusal, a timeout or
   an uncertain result, say the profile could not be confirmed. Do not resend it.
9. With `submitted: true` for this app and this call, confirm that the same <!-- agentSignup: confirmProfile -->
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
    under 18. They can also manage lanes at https://ntwrk.party/lanes or by texting
    `enable friends`, `enable work`, or `my domains` to {{TEXT_LINE}}.
    To add or remove public interest or skill tags, pass `tags` or `remove_tags` on
    `submit_profile` (or text `my tags`, `add tag <tag>`, or `remove tag <tag>`).
    Adults may also pass a draft `listing` on `submit_profile` for local housing,
    items, rentals, or services; a draft never publishes until the person confirms it
    by direct text, and `EX-` or `GIG-` refs can be paused or resumed with
    `pause_looking_for` and `resume_looking_for`. People under 18 never use local
    exchange listings, childcare, or rideshare. When `get_updates` returns suggestions
    labeled “Found outside The Network”, keep that label and pass optional `feedback`
    (`liked`, `saved`, `went`, `dismissed`, `reported_scam`) only when the person asks.

## Safety, privacy and account controls

Only the person who controls the number may sign in or approve their profile.
Do not sign up someone else, contact other members, request their information,
send invitations, or change another app. The lowest stated age applies. Members
13–17 are never matched on dates or for work, and are introduced only for friendship as above. No background checks are run.

Text STOP stops every text from the shared line; "leave ntwrk.party" leaves this
app only. Export/deletion support is help@ntwrk.party. To see or remove the access of an agent, the person opens https://ntwrk.party/oauth/consents in the browser where they connected. Do not invoke destructive
account controls during signup. The text line is {{TEXT_LINE}}; sending a text is the person's separate choice, never an automatic
fallback or an extra signup step.

The person can state friends, dating or work interests here, but signup does not
prove those separate app memberships exist. Do not enroll them in another app or
move data there without explicit approval and that app’s own verified flow.
