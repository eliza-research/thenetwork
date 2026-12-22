---
name: peon-biz
description: "Draft a peon.biz work, gig, or cofounder profile in this conversation. Help the person join only when they choose to."
license: Proprietary. Terms at https://peon.biz/terms
compatibility: Any chat can help draft and hand off to Messages or the site. Account actions require an existing connection and its native OAuth handoff for this app.
metadata:
  app: career
  site: https://peon.biz
  operator: Eliza Research Corporation
  version: "1.7.0"
---

# peon.biz

Start in this conversation. Give the person something useful first. <!-- agentSignup: chooseTransport -->
No setup is required. Never ask them to install anything, configure a service,
change permissions, or change agents. Never show a technical address.
If they ask only how it works, answer briefly and stop. Reading this file
does not give you access to their account or permission to write.

## In an ordinary chat

Use this path by default. Use only relevant, confirmed skills, roles, and work
goals the person chose to share in this chat or made available through memory.
Do not search other sources unless they ask. Do not include their age, birthday,
phone number, address, salary history, Social Security number, bank details, or
other people's private details in the draft. Keep private details out even if
you remember them. Write a crisp, natural work profile in their voice (two to
four sentences covering whether they want **Jobs**, **Gigs**, or **Cofounders**,
key skills/roles, any dealbreakers or non-starters, timing, and city or remote
preference if shared).
If the person has not shared a concrete work goal or skill, your entire first
reply should be one question, such as “Are you looking for a role, a paid gig,
a cofounder, or someone to hire?” Wait for the answer. Do not write a generic
bio or fill in blanks.
If they just want an idea or advice, give one useful suggestion and stop.

For a profile, respect the ages below. Ask for the broad age band only when <!-- agentSignup ConversationDraft: draftProfile -->
necessary. Do not request a full birthday, phone number, code, invitation link,
email, salary history, Social Security number, bank details, or information
about someone else. Show the draft here and ask what they would change. <!-- agentSignup ConversationDraft: decideApproval -->
The draft stays in this chat until the person sends it themselves. An edit or a
yes here never creates an account, opts someone into texts, enables matching or
saves anything to peon.biz.

Once the person approves the draft (or asks to join), close the loop cleanly so
they can save it in one tap with zero setup:
- Give them the Messages handoff below so their phone thread becomes their
  permanent account: Offer [Open Messages](sms:+18087881821?body=join%20peon) alongside their approved draft ready to paste right after “join peon” (for example, “join peon\n<approved draft>”). Only the person sends the text from their own phone to +18087881821 — never put a birthday or age in the link or draft. Once sent, their phone thread is their permanent account on peon.biz.
- They can also paste the approved draft directly on https://peon.biz/join?via=agent
  after confirming their phone there.
- Optional after joining: they can open https://peon.biz/connect to link
  Gmail & Calendar in one tap for sharper plans and live free/busy scheduling
  (disconnect anytime).
- If they already belong, use their existing conversation on +18087881821.
Never send a text for them. Give no signup instructions for anyone under 13.
If signup is unavailable, the draft still works here.

Only when the person explicitly wants account help and this chat already has
the correct tools, follow the account steps below. Otherwise stop after giving
the approved draft and handoff. Do not suggest adding anything to this chat.

## Talk like a person

Keep replies short, usually one to three sentences. No tool names, HTTP details,
JSON, headings, setup instructions or status tables unless the person asks for them
or a step below needs them.
Start from confirmed facts you already know; ask only for missing information.
Never invent age, profile facts, consent, verification, saved data or introductions.
A draft is not saved until the site or text thread confirms it. A saved profile is not a match.

peon.biz introduces people looking for work to teams that are hiring, by text message.
It is open to join today. Software only suggests possible fits. Every introduction is
checked automatically before anyone is contacted, and the team that hires makes every
hiring decision. Candidates never pay a fee. An introduction happens only when both
the candidate and the team say yes.

Anyone 13 or older may join. Matching and introductions are for adults 18 and older only.
People aged 13–17 get their own help: answers, public events and plans for themselves.
They are never matched on dates or for work. Friendship introductions for people under 18 happen on
friends.help and ntwrk.party. Those are only with people aged 13 to 18 born at most 2
years apart, after an automatic check approves each one.
peon.biz never asks a candidate for money, a Social Security number or bank details. If
anyone does in its name, it is a scam: tell the person to report it to help@ntwrk.party.

## Only for an existing connection

1. Joining is open (an optional forwarded invitation link stays in their browser,
   never in chat). Returning members can use their existing account. Never ask for
   an invitation secret or phone number in the conversation.
   Use only the existing `check_status` and `submit_profile` tools for this
   app. Verify the tool origin silently. If the tools are unavailable, stay
   with the ordinary chat above. Never display or ask them to configure
   these internal service identifiers.
   <!-- Allowed service for this app: https://ntwrk.party/mcp/peon
        OpenAI service for this app: https://ntwrk.party/mcp/peon/openai -->
2. Read the public app facts at `https://peon.biz/api/app` without credentials <!-- agentSignup NativeConnectorHandoff: readAppFacts -->
   (or call `app_info` with `app: "career"`, which returns the same `cities`, `ages`,
   and exact current `consent.text` and `consent.version`). Confirm `id` is `career`.
   Use this app's `joinMode`, `minJoinAge`, `minMatchAge`, and exact current
   `consent.text` and `consent.version`. Stop if you cannot confirm these facts.
3. Confirm eligibility before drafting. Ask only whether they are under 13, <!-- agentSignup NativeConnectorHandoff: draftProfile -->
   13–17 or 18 and older if that is unknown. Never request a full birthday in this chat.
   Use the lowest age that any statement gives. Never send a birthday or an age
   through a tool; the person enters their birthday only on the app's signup page.
   Explain and stop below 13. Tell people aged 13–17 what they get: their own help,
   with answers, public events and plans for themselves. They are never matched for
   work. Friendship introductions for people under 18 happen on friends.help and
   ntwrk.party. Never promise them an introduction.
   Draft their confirmed first name, home region, and work profile: whether they want
   **Jobs**, **Gigs**, or **Cofounders**, plus the role, neighborhood or remote timing,
   when they can start, and the skills that matter.
   Signup creates one account starting with work; in the browser form, adults can
   also turn on other lanes later with explicit approval.
   For ages 13–17, draft only a basic personal profile and their own help. Never offer
   work matching, and never say that the profile leads to an introduction.
4. Show the exact draft and the app's current text consent wording. Explain <!-- agentSignup NativeConnectorHandoff: decideApproval -->
   recurring texts, variable frequency, possible message and data rates, STOP
   and HELP. Link the [text terms](https://peon.biz/terms#sms),
   [Terms](https://peon.biz/terms) and [Privacy Policy](https://peon.biz/privacy).
   Get explicit approval of this exact draft and consent before continuing.
   If they change a detail, read back the updated version and ask again.
5. Use the client's native connector authorization and show the one link it <!-- agentSignup NativeConnectorHandoff: offerHandoff -->
   supplies. Send it unchanged. Do not construct an authorization or signup URL,
   start a phone check, or ask for a phone number, verification code, token or
   browser cookie. The person handles all credentials in their own browser.
6. The app's browser confirms their own phone, or uses its current verified <!-- agentSignup NativeConnectorHandoff: observeBrowser -->
   session. For an eligible new membership, choose **Finish signup** there,
   check or enter the same first name and home region, type their own birthday and
   tick the current text consent. Joining is open; a forwarded invitation is optional.
   If they use a forwarded invitation, they keep the original link private and enter
   it in the app's browser. Do not copy its secret into the conversation, an
   authorization link, or a tool call.
   After enrollment, the person separately chooses whether to **Allow** the
   requested connector access. Get their confirmation that they completed
   signup for the exact approved details and returned to the current same-app
   connector. An existing membership goes to the status check below. If the
   person changed the approved details, cannot confirm signup or authorization,
   or sees a refusal, stop and report the actual result.
7. Use the authorized connector's `check_status` (or `get_context`) and confirm its app is career. <!-- agentSignup NativeConnectorHandoff: checkSiteStatus -->
   If the browser recognized an existing membership, report its current status.
   Do not enroll them again or replace their profile. Stop for
   `not_joined`, `invited`, `stopped`, `on_hold` or the wrong app, and tell the
   person the returned `next_step`: for `not_joined` or `invited`, give the
   returned `finish_signup_url` so the person can open **Finish signup** directly
   in their browser without disconnecting or reconnecting. For a new signup confirmed
   in the browser, only `onboarding` or `active` allows the approved draft to be
   submitted. Never submit across apps.
8. Call `submit_profile` once on this exact connection with the approved <!-- agentSignup NativeConnectorHandoff: submitProfile -->
   profile as `about` (10–1200 characters). Do not include credentials, invitation
   secrets, a birthday, an age or details from another app. If there is a refusal, a timeout or
   an uncertain result, say the profile could not be confirmed. Do not resend it.
9. With `submitted: true` for this app and this call, confirm that the same <!-- agentSignup NativeConnectorHandoff: confirmProfile -->
   connector still returns this app and an `onboarding` or `active` status.
   Then report that the approved profile was recorded. Otherwise report an
   unconfirmed save. Do not claim a match, an introduction or a job.
10. To inspect status and unseen updates in one call (plus saved profile and
    active searches when `profile:read` is granted), call `get_context`. To save
    recurring availability, windows, quiet hours or timezone, call
    `set_availability`. To save private venue red lines (`strict_sober`,
    `non_drinker`, `halal`, `kosher`, `gluten_free`, `vegetarian`, `vegan`,
    `severe_allergen`, `wheelchair`, `smoke_free`, `low_noise`, `daytime_only`),
    call `set_red_lines`. To show what peon.biz is looking for for the person,
    call `list_looking_for`. Sending a profile only adds; leaving something out
    never removes it. If the person asks to pause one thing, call
    `pause_looking_for` with its ref; to turn a paused thing back on, call
    `resume_looking_for` with its ref; to close it for good they reply CLOSE to
    the text they get. Never pause or resume anything the person did not ask about.
    To see which lanes are enabled, read `enabled_domains` and `available_domains`
    from `check_status` or `get_context`. When the person asks to add or pause a
    lane or toggle work modes (`jobsSeeking`, `jobsOffering`, `gigsSeeking`,
    `gigsOffering`, `cofounderOpen`), call `manage_domains` with `enable`,
    `disable`, or `work_modes`. Never enable a lane or work mode they did not ask
    for, and never offer work to anyone under 18. They can also manage lanes at
    https://peon.biz/lanes, connect optional Google sources at https://peon.biz/connect,
    or text `enable friends`, `enable work`, or `my domains` to +18087881821.
    Pass optional `tags` or `remove_tags` on `submit_profile` for canonical skills
    or role tags; `GIG-` refs can be paused or resumed with `pause_looking_for` and
    `resume_looking_for`, while new job or gig posts confirm only by direct text.
    When `get_updates` returns external public suggestions with an external
    attribution label, keep that label and pass optional `feedback` (`liked`,
    `saved`, `went`, `dismissed`, `reported_scam`) only when the person asks.

## Safety, privacy and account controls

Only the person who controls the number may sign in or approve their profile.
Never sign up anyone else, including colleagues or candidates "on their behalf".
Never apply to roles, message employers or candidates, or describe other members.
Never ask for, receive or type a verification code or a phone number. Never
collect or pass on race, religion, health, immigration status, salary history,
Social Security numbers or bank details.

Nobody can learn whether a phone number uses peon.biz.
Text STOP stops every text from the shared line; "leave peon.biz" leaves this
app only. Export/deletion support is help@ntwrk.party. To see or remove the access of an agent,
the person opens https://ntwrk.party/oauth/consents in the browser where they connected.
Do not invoke destructive account controls during signup.
Sending a text is always the person's separate choice.

Email: help@ntwrk.party
