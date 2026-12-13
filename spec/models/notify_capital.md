# Inbox and network capital

## Story: Inbox and network capital

A member needs to receive each relevant update once and get credit for confirmed activity.

### Safety rules and reachability

Check notification projection and deduplication and the network capital ledger. The model defines the checks in `safety`, the reachable states in `witness_*`, and the replay traces in `run` definitions.

Production uses the generated [notification delivery rules](../notificationDelivery.md) for timing, caps, and surface scoring, the [notification dispatch machine](../notificationDispatch.md) for digest rechecks, recording and queued relevance, and the [inbox acknowledgement machine](../notificationAcknowledgement.md) for scoped reads, current-opportunity output, update tokens, seen writes, and action feedback. This model retains text identity and seen writes. The acknowledgement specification covers the opportunity lookup and whether an item is returned.

The model records the chosen outcome surface. It abstracts an assistant deep link and a button page with that assistant first as the same target. The VibeLang dispatch shell rechecks the recipient before recording. The Postgres store locks the selected items in ID order, checks that each still belongs to the recipient and remains pending, and records the claim and notice flags in one transaction. The machine treats that transaction's response as an effect result.

A digest needs an active membership in the sending app and in each item's app. A pause in either one stops proactive content. Requested updates still qualify. Planning and rechecking can remove ineligible items. Recording and sending recheck the complete chosen set. Once queued, the text cannot change. An item from a newly paused app stops the whole text if it contains proactive content from that app.

A queued digest reserves its place in the budget. A parked message or an uncertain outcome keeps that reservation. The model represents both by leaving the row queued. A confirmed refusal, expiry, removal or obsolete message releases the reservation when the store reconciles it. The item remains available to read while its membership and retention allow. Its used dispatch identity prevents automatic retries. Only a sent message can count as an ignored assistant link. The historical `refusedItemsStayPending` check requires another automatic dispatch and stays outside safety. A service commit includes recording and queuing. The two model steps also cover a scheduler with a separate sink.

Opening the inbox on an assistant clears its streak of ignored links. Disconnecting and reconnecting alone preserves the streak. Clearing it restores the option for an active assistant. The separate score still includes the total number of ignored links.

The model records each pending delivery's outcome and its effect on the surface signal in one step. The store commits both changes together. The model's token action combines redemption and display. In production, an app-scoped read marks only selected unseen items, and a surface that resolves subject IDs may acknowledge their display separately. The Network uses [booked meeting settlement](../meetingSettlement.md) to decide which attendance and feedback events to write to the capital ledger. This model's plan action represents two accepted seats with booking receipts. Its feedback action represents an exact prompt and a timely reply. Factual confirmation and worthwhile feedback are separate parts of that reply. The model takes the interpreted worthwhile signal as input. A direct positive account of the experience can supply that signal.

The generated [Capital ledger spec](../capitalLedger.md) governs event admission, contribution qualification, append-only reversals, and which entries count against the rolling credit cap. The [Capital levers](../capitalLevers.md) use admitted credits to calculate allowances. The signed [contribution history](../contributionHistory.md) replays committed app events and projects only the current adult member's verified acts.

Part B uses `mem` for the private projection of a batch, `unit` for the events that pass admission and `published` for the shared reader. Admission is evaluated as events arrive in the model. The service evaluates the same ordered batch at save under the app lock. The shared reader changes only at commit, erasure or reload. Its view must agree with replay even while a unit is open. Aborting the unit or forgetting a member rebuilds the view from stored events. An age restriction takes effect no earlier than the latest accepted event. Erasing an inviter removes the attribution on an invitee's join. The model checks that the remaining member is still known. Deleting other shared evidence can change balances. Lever thresholds, fraud review, credit decay, stake collection and cap arithmetic belong to the generated rules and ledger tests.

Imported from `quint/notify_capital.qnt` at `30d950e`. See [model index](README.md) for scope and commands.

```quint
// quint-check: max-steps=25 max-samples=6000 verify-steps=3
//
// The single inbox (packages/notify) and the network capital ledger (packages/capital), as they are
// on branch wave2/notify_capital (base ad67275 plus the fixes for SD-049, SD-150, SD-151, SD-153,
// SD-154, SD-156, SD-303 (dedupe key), SD-341 and SD-350). Plan: docs/research/2026-11-07-state-machines.md
// section 6.17. Source reports: docs/research/state-machines/blooio-notify.md sections 15-22 and
// capital.md sections 1-10. Findings: docs/research/quint-findings/notify_capital.md.
//
// Two parts in one file, with no shared state:
//  - Part A (Notify). One person, two apps (ntwrk, slop), two Network texts (each its own inbox
//    subject, SD-303), two items from Notifier.add, two scheduler replicas, one assistant surface
//    (claude), the outbound queue as an oracle that can send or refuse a row.
//  - Part B (Capital). Three members, one plan (o1), one help round (o2), the in-memory ledger of the
//    runtime, the unit of work, network.capital_events (in seq order), forget and restart.
//
// Machines: notify-item, notify-weekly-cap, assistant-surface-signal (Part A); capital-member-eligibility,
// capital-event-intake, capital-vouch-lifecycle, capital-plan-commitment, capital-entry-reversal (credit
// only), capital-service-persistence (Part B).
// Multipliers, decay and the
// period cap are fixed at 1 (an abstraction: they change amounts, not which state is reached).
//
// Oracles (quint/README.md rule 7): due time, quiet hours, the surface score in resolveDelivery, the
// outbound queue decision (consent ledger, person cap, provider), and the clock skew.
//
// `safety` holds every invariant that the code on this branch keeps. The invariants that still fail
// are named values outside `safety`; each has a comment with the register id and the reason it is
// not fixed (skipped, not reproduced, refuted, or a residual found by this model).
//
// COMPARISON WITH BRANCH vibestack-matching (2026-11-18). The code by name: (Notifier.plan, dispatch, recordSent,
// stillNeeded in packages/notify/src/scheduler.ts; PgNotifyStore.addItem, recordDelivery;
// service.ts delivered, notifyRecipient, notifySink; runtime.ts start, save, writeUnit, forget;
// packages/network/src/capital.ts capitalWiring). In agreement: the weekly cap (default 2, the
// weeklyDigest decision keeps only requested items over the cap), MAX_IGNORED_STREAK, the dedupe key,
// the delivery id hash, recordDelivery (one transaction, locks the pending items in id order, refuses
// a known id or a notified, seen or expired item: SD-150), stillNeeded, the recipient (first member
// with an address, The Network first).
// CLOSED in the code on this branch (2026-11-21, checked in the code; the model keeps the fixed behavior):
//  - SD-151: Notifier.recordSent calls PgNotifyStore.addDelivered, which inserts the item, the net:<id> delivery
//    and notified_at in one transaction [noRepeatOfNetworkText]
//    (packages/network/test/notify-recorded-text.integration.test.ts).
//  - SD-153: migration 0073 adds network.capital_events.seq (identity), 0075 adds it where it is missing; runtime.ts start() replays `order by seq`.
//  - SD-156: capitalWiring.onLedger answers whether the ledger took the event, and writeUnit stores only the
//    events it took, in emit order (packages/network/test/capital-ledger.integration.test.ts).
//  - SD-150 (cap part, found by this model): PgNotifyStore.recordDelivery checks the weekly cap again
//    under a lock of the person, so two overlapping replicas cannot both record a counting digest
//    [schedulerRespectsCap] (packages/notify/test/wiring.test.ts "SD-150").
module notify_capital {

  // ================================================================================================
  // Part A: Notify
  // ================================================================================================

  pure val APPS = Set("ntwrk", "slop")
  // Network texts. Model a subject by its text ID. The stored subject may also carry the exact
  // opportunity ID (SD-303, SD-430).
  pure val TEXTS = Set(1, 2)
  pure val ADDED = Set(3, 4)
  pure val SUBJECTS = TEXTS.union(ADDED)
  pure val REPLICAS = Set("r1", "r2")
  // weeklyCap. The code default is 2 (scheduler.ts). The model uses 1 so that two counting texts
  // are already over the cap; the cap logic (scheduler.ts) is the same for any value.
  pure val CAP = 1
  // surface.ts
  pure val MAX_IGNORED_STREAK = 2

  // The dedupe key is person|app|event|subject (store.ts dedupeKey). One person: the subject is the
  // key, and each subject belongs to one app (odd: ntwrk, even: slop).
  pure def subjApp(s: int): str = if (s % 2 == 1) "ntwrk" else "slop"

  // notify.inbox_items. `notified` is "" (null), "net" (a net:<message id> delivery from recordSent)
  // or "ntf" (a scheduler delivery). `text` is the Network text that created the item (0 for add).
  type Item = { exists: bool, text: int, requested: bool, seen: bool, notified: str }
  // A member-facing Network text (network.messages) and its projection into the inbox
  // (runtime.ts, service.ts).
  type NetText = { sent: bool, proactive: bool, projected: bool }
  // notify.deliveries. The scheduler's delivery id is a hash of the person and the item ids
  // (scheduler.ts), so a delivery is keyed by its item set.
  type Deliv = { items: Set[int], counts: bool, target: str, outcome: str }
  // platform.outbound row of a scheduler text (row id = delivery id). `via` is the app of the network
  // member the text goes out on (service.ts). `pausedLeak` records, at send time, that the
  // text carried a proactive item of an app whose member was paused.
  type QRow = { status: str, proactive: bool, via: str, pausedLeak: bool }
  // One replica's dispatch in flight (scheduler.ts).
  type Rep = { phase: str, items: Set[int], counts: bool, target: str, via: str }
  // notify.surface_signals for the assistant surface "claude".
  type Sig = { exists: bool, everCreated: bool, active: bool, streak: int, usedWhileDropped: bool }

  var items: int -> Item
  var net: int -> NetText
  var netDel: int -> bool
  var netDelCounts: int -> bool
  var ntf: Set[int] -> Deliv
  var queue: Set[int] -> QRow
  var rep: str -> Rep
  var sig: Sig
  // platform.memberships.state per app: "active", "invited" or "removed".
  var ms: str -> str
  // network.members participation of the person's member in each app (paused or held).
  var paused: str -> bool

  pure val NO_ITEM: Item = { exists: false, text: 0, requested: false, seen: false, notified: "" }
  pure val IDLE: Rep = { phase: "idle", items: Set(), counts: false, target: "", via: "" }

  // ------------------------------------------------------------------------------------------------
  // Derived reads

  // peopleWithPending and unseen.filter(notifiedAt undefined) (pg-store.ts, scheduler.ts).
  def pending: Set[int] = SUBJECTS.filter(s => items.get(s).exists and not(items.get(s).seen) and items.get(s).notified == "")

  def recipientApp: str =
    if (ms.get("ntwrk") == "active") "ntwrk" else if (ms.get("slop") == "active") "slop" else ""

  def itemAllowed(s: int, via: str): bool =
    if (via == "") false
    else ms.get(via) == "active" and ms.get(subjApp(s)) == "active" and
      (items.get(s).requested or (not(paused.get(via)) and not(paused.get(subjApp(s)))))

  // capSendsSince: deliveries that count toward the cap, net: and ntf_ alike (pg-store.ts capSendsSince).
  // The model has no time: every delivery is inside the 7-day window.
  def capCount: int =
    TEXTS.filter(t => netDel.get(t) and netDelCounts.get(t)).size()
    + ntf.keys().filter(k => ntf.get(k).counts).size()

  // A surface is usable when active and its streak is under 2 (surface.ts).
  def claudeUsable: bool = sig.exists and sig.active and sig.streak < MAX_IGNORED_STREAK

  // resolveDelivery is an oracle (a score): it can pick the assistant only when it is usable.
  def targets: Set[str] = if (claudeUsable) Set("imessage", "claude") else Set("imessage")

  // The surface_signals insert trigger (retention.sql): a person with a membership that is not
  // removed keeps or gets signals; after erasure the insert is skipped.
  def signalsAllowed: bool = APPS.exists(a => ms.get(a) != "removed")

  // ------------------------------------------------------------------------------------------------
  // Actions: the Network side

  // A Network send that the adapter accepted (runtime.ts). The Network does its own consent
  // checks; it does not send a proactive text to a paused member.
  action netSend(t: int, proactive: bool): bool = all {
    not(net.get(t).sent),
    ms.get(subjApp(t)) == "active",
    not(proactive and paused.get(subjApp(t))),
    net' = net.set(t, { sent: true, proactive: proactive, projected: false }),
    items' = items, netDel' = netDel, netDelCounts' = netDelCounts, ntf' = ntf, queue' = queue, rep' = rep,
    sig' = sig, ms' = ms, paused' = paused,
  }

  // projectNotifications -> delivered -> recordSent -> store.addDelivered: ONE transaction
  // (scheduler.ts, pg-store.ts addDelivered; SD-151 fix 472cecb). It inserts the item (or
  // finds it by its dedupe key, modeled here by the text ID) and, when the item is
  // not notified, records the net:<id> delivery of that item alone. A throw rolls back both, so an
  // item made from a Network text is never pending. The projection selects members whose account is
  // not removed (runtime.ts); the inbox insert trigger refuses a removed scope (retention.sql).
  action projRecord(t: int): bool = {
    val x = net.get(t)
    val it = items.get(t)
    all {
      x.sent, not(x.projected),
      ms.get(subjApp(t)) != "removed",
      if (it.exists) all {
        // A repeat of the same text (the projection after a crash): the item is already notified.
        items' = items, netDel' = netDel, netDelCounts' = netDelCounts,
      } else all {
        items' = items.set(t, { exists: true, text: t, requested: not(x.proactive), seen: false, notified: "net" }),
        netDel' = netDel.set(t, true),
        netDelCounts' = netDelCounts.set(t, x.proactive),
      },
      net' = net.set(t, { ...x, projected: true }),
      ntf' = ntf, queue' = queue, rep' = rep, sig' = sig, ms' = ms, paused' = paused,
    }
  }

  // Notifier.add -> store.addItem (scheduler.ts): insert or find by the dedupe key. No
  // production producer calls it (see ADDED). The insert trigger refuses a removed scope.
  action notifyAdd(s: int, requested: bool): bool = all {
    ADDED.contains(s),
    not(items.get(s).exists),
    ms.get(subjApp(s)) != "removed",
    items' = items.set(s, { exists: true, text: 0, requested: requested, seen: false, notified: "" }),
    net' = net, netDel' = netDel, netDelCounts' = netDelCounts, ntf' = ntf, queue' = queue, rep' = rep,
    sig' = sig, ms' = ms, paused' = paused,
  }

  // ------------------------------------------------------------------------------------------------
  // Actions: the scheduler (Notifier.dispatch, one replica). Each await between two commits is a
  // separate action, so the other replica, the projection and the member can run in between.

  // plan (scheduler.ts). Writes nothing but tokens (not modelled). Due time and
  // quiet hours are oracles: a hold is simply no step.
  action plan(r: str, target: str): bool = {
    val via = recipientApp
    val p = pending.filter(s => itemAllowed(s, via))
    val overCap = capCount >= CAP and p.exists(s => not(items.get(s).requested))
    val send = if (overCap) p.filter(s => items.get(s).requested) else p
    all {
      rep.get(r).phase == "idle",
      via != "",
      p != Set(),
      send != Set(),
      target.in(targets),
      rep' = rep.set(r, { phase: "planned", items: send, counts: send.exists(s => not(items.get(s).requested)), target: target, via: via }),
      items' = items, net' = net, netDel' = netDel, netDelCounts' = netDelCounts, ntf' = ntf, queue' = queue,
      sig' = sig, ms' = ms, paused' = paused,
    }
  }

  // The re-read before record (scheduler.ts): keep items still unseen and unnotified. With
  // fewer items the plan is rebuilt (a new id, a new surface choice) for the recipient read again
  // (directory.get, scheduler.ts); with no recipient left the plan is cancelled (scheduler.ts).
  // The cap is checked again when the plan is recorded (recordDelivery).
  action reread(r: str, target: str): bool = {
    val x = rep.get(r)
    val fresh = x.items.intersect(pending).filter(s => itemAllowed(s, recipientApp))
    all {
      x.phase == "planned",
      target.in(targets),
      rep' = if (fresh == Set()) rep.set(r, IDLE)
             else if (fresh == x.items and x.via == recipientApp) rep.set(r, { ...x, phase: "checked" })
             else rep.set(r, { ...x, phase: "checked", items: fresh, counts: fresh.exists(s => not(items.get(s).requested)), target: target, via: recipientApp }),
      items' = items, net' = net, netDel' = netDel, netDelCounts' = netDelCounts, ntf' = ntf, queue' = queue,
      sig' = sig, ms' = ms, paused' = paused,
    }
  }

  // recordDelivery for the scheduler's delivery, one transaction (scheduler.ts,
  // pg-store.ts deliveryIn). SD-150 fix a66f44e: it locks the items (select for update) and records
  // nothing when the delivery id exists, or an item is gone or already notified. dispatch then
  // cancels the plan (scheduler.ts). SD-150 cap fix (spec/notificationDispatch.md
  // digestWithinWeeklyCap): under a lock of the person, a counting digest is recorded only while the
  // counted deliveries are under the cap.
  action recordDelivery(r: str): bool = {
    val x = rep.get(r)
    val open = x.items.forall(s => pending.contains(s) and itemAllowed(s, x.via))
    val withinCap = not(x.counts) or capCount < CAP
    all {
      x.phase == "checked",
      if (ntf.keys().contains(x.items) or not(open) or not(withinCap)) all {
        rep' = rep.set(r, IDLE), ntf' = ntf, items' = items,
      } else all {
        rep' = rep.set(r, { ...x, phase: "recorded" }),
        ntf' = ntf.put(x.items, { items: x.items, counts: x.counts, target: x.target, outcome: "open" }),
        items' = SUBJECTS.mapBy(s => if (x.items.contains(s)) { ...items.get(s), notified: "ntf" } else items.get(s)),
      },
      net' = net, netDel' = netDel, netDelCounts' = netDelCounts, queue' = queue, sig' = sig, ms' = ms, paused' = paused,
    }
  }

  // sink.enqueue -> notifySink (service.ts): a unit of work queues a system send on the
  // member of `via`. The queue row id is the delivery id; a second enqueue of the same id is a no-op.
  action enqueue(r: str): bool = {
    val x = rep.get(r)
    all {
      x.phase == "recorded",
      rep' = rep.set(r, IDLE),
      queue' = if (queue.keys().contains(x.items)) queue
               else queue.put(x.items, { status: "queued", proactive: x.counts, via: x.via, pausedLeak: false }),
      items' = items, net' = net, netDel' = netDel, netDelCounts' = netDelCounts, ntf' = ntf,
      sig' = sig, ms' = ms, paused' = paused,
    }
  }

  // A replica stops (crash, deploy, a throw) anywhere in dispatch. "A crash after this and before
  // enqueue loses one text, never sends two" (scheduler.ts).
  action crash(r: str): bool = all {
    rep.get(r).phase != "idle",
    rep' = rep.set(r, IDLE),
    items' = items, net' = net, netDel' = netDel, netDelCounts' = netDelCounts, ntf' = ntf, queue' = queue,
    sig' = sig, ms' = ms, paused' = paused,
  }

  // ------------------------------------------------------------------------------------------------
  // Actions: the outbound queue (oracle)

  // stillNeeded at send time (scheduler.ts, channel.ts): the delivery exists, every
  // original item exists and is not expired, and at least one item is unseen.
  def stillNeeded(k: Set[int]): bool =
    ntf.keys().contains(k) and k.forall(s => items.get(s).exists) and k.exists(s => not(items.get(s).seen))

  // The queue sends the row. Assumption: the queue refuses a proactive row to a paused member of the
  // row's own app (the member checks of the app the row is queued on), and the row's member must be live.
  action queueSend(k: Set[int]): bool = {
    val q = queue.get(k)
    all {
      queue.keys().contains(k), q.status == "queued",
      stillNeeded(k),
      k.forall(s => itemAllowed(s, q.via)),
      queue' = queue.set(k, { ...q, status: "sent",
        pausedLeak: k.exists(s => not(items.get(s).requested) and (paused.get(subjApp(s)) or paused.get(q.via))) }),
      items' = items, net' = net, netDel' = netDel, netDelCounts' = netDelCounts, ntf' = ntf, rep' = rep,
      sig' = sig, ms' = ms, paused' = paused,
    }
  }

  action queueEnd(k: Set[int], status: str): bool = {
    val q = queue.get(k)
    all {
      queue.keys().contains(k), q.status == "queued",
      if (stillNeeded(k)) status.in(Set("refused", "expired")) else status == "obsolete",
      queue' = queue.set(k, { ...q, status: status }),
      items' = items, net' = net, netDel' = netDel, netDelCounts' = netDelCounts, ntf' = ntf, rep' = rep,
      sig' = sig, ms' = ms, paused' = paused,
    }
  }

  // ------------------------------------------------------------------------------------------------
  // Actions: the member and the assistant

  // readUpdates without a token (scheduler.ts, service.ts, MCP get_updates): touch, then mark the
  // app's selected unseen items seen. Production separately limits the response to current items.
  action readApp(app: str, surface: str): bool = all {
    ms.get(app) == "active",
    SUBJECTS.exists(s => items.get(s).exists and subjApp(s) == app and not(items.get(s).seen))
      or (surface == "claude" and (not(sig.exists) or sig.streak > 0)),
    items' = SUBJECTS.mapBy(s => if (items.get(s).exists and subjApp(s) == app) { ...items.get(s), seen: true } else items.get(s)),
    sig' = if (surface == "claude" and signalsAllowed)
             { ...sig, exists: true, everCreated: true, streak: 0, usedWhileDropped: sig.streak >= MAX_IGNORED_STREAK }
           else sig,
    net' = net, netDel' = netDel, netDelCounts' = netDelCounts, ntf' = ntf, queue' = queue, rep' = rep,
    ms' = ms, paused' = paused,
  }

  // The member opens the deeplink of a sent text on Claude and the assistant redeems its token
  // (scheduler.ts redeem): the token's items are seen, the delivery is "acted", the streak resets.
  action redeem(k: Set[int]): bool = all {
    ntf.keys().contains(k), ntf.get(k).target == "claude", ntf.get(k).outcome == "open",
    queue.keys().contains(k), queue.get(k).status == "sent",
    items' = SUBJECTS.mapBy(s => if (k.contains(s) and items.get(s).exists) { ...items.get(s), seen: true } else items.get(s)),
    ntf' = ntf.set(k, { ...ntf.get(k), outcome: "acted" }),
    sig' = if (signalsAllowed) { ...sig, exists: true, everCreated: true, streak: 0 } else sig,
    net' = net, netDel' = netDel, netDelCounts' = netDelCounts, queue' = queue, rep' = rep, ms' = ms, paused' = paused,
  }

  action sweepOne(k: Set[int]): bool = all {
    ntf.keys().contains(k), ntf.get(k).outcome == "open",
    queue.keys().contains(k), queue.get(k).status != "queued",
    ntf' = ntf.set(k, if (queue.get(k).status == "sent") { ...ntf.get(k), outcome: "ignored" }
      else { ...ntf.get(k), counts: false, outcome: "unsent" }),
    sig' = if (queue.get(k).status == "sent" and ntf.get(k).target == "claude" and signalsAllowed)
             { ...sig, exists: true, everCreated: true, streak: sig.streak + 1, usedWhileDropped: false }
           else sig,
    items' = items, net' = net, netDel' = netDel, netDelCounts' = netDelCounts, queue' = queue, rep' = rep,
    ms' = ms, paused' = paused,
  }

  // OAuth grant on or off (service.ts, pg-store.ts setActive). It does not touch the streak.
  action setActive(b: bool): bool = all {
    signalsAllowed, not(sig.exists and sig.active == b),
    sig' = if (sig.exists) { ...sig, active: b } else { ...sig, exists: true, everCreated: true, active: b },
    items' = items, net' = net, netDel' = netDel, netDelCounts' = netDelCounts, ntf' = ntf, queue' = queue, rep' = rep,
    ms' = ms, paused' = paused,
  }

  // The member pauses or resumes in one app (participation state, safety hold).
  action setPaused(app: str, b: bool): bool = all {
    paused.get(app) != b,
    paused' = paused.set(app, b),
    items' = items, net' = net, netDel' = netDel, netDelCounts' = netDelCounts, ntf' = ntf, queue' = queue, rep' = rep,
    sig' = sig, ms' = ms,
  }

  // An invited membership completes its join.
  action acceptInvite(app: str): bool = all {
    ms.get(app) == "invited",
    ms' = ms.set(app, "active"),
    items' = items, net' = net, netDel' = netDel, netDelCounts' = netDelCounts, ntf' = ntf, queue' = queue, rep' = rep,
    sig' = sig, paused' = paused,
  }

  // "leave <app>": the canonical removal and notify.forget_data(person, app) in one transaction
  // (runtime.ts, retention.sql). Items of the app go, deliveries are trimmed and an
  // empty one is deleted, queue rows of that member are dropped. SD-341 fix 428e246 (retention.sql
  // and migration 0057): signals stay when another membership is not removed (active or invited),
  // the same rule as the insert trigger.
  action leave(app: str): bool = {
    val keep = APPS.exists(a => a != app and ms.get(a) != "removed")
    val left = SUBJECTS.filter(s => items.get(s).exists and subjApp(s) != app)
    all {
      ms.get(app) == "active",
      // One app at a time; the person keeps one other membership. Full erasure of the person is the
      // identity_sagas model.
      APPS.exists(a => a != app and ms.get(a) != "removed"),
      ms' = ms.set(app, "removed"),
      items' = SUBJECTS.mapBy(s => if (subjApp(s) == app) NO_ITEM else items.get(s)),
      ntf' = ntf.keys().filter(k => ntf.get(k).items.intersect(left) != Set())
               .mapBy(k => { ...ntf.get(k), items: ntf.get(k).items.intersect(left) }),
      queue' = queue.keys().mapBy(k => if (queue.get(k).via == app and queue.get(k).status == "queued") { ...queue.get(k), status: "dropped" } else queue.get(k)),
      sig' = if (keep) sig else { ...sig, exists: false, active: false, streak: 0, usedWhileDropped: false },
      netDel' = netDel, netDelCounts' = netDelCounts, net' = net, rep' = rep, paused' = paused,
    }
  }

  // ------------------------------------------------------------------------------------------------
  // Invariants (Part A)

  def sentRows: Set[Set[int]] = queue.keys().filter(k => queue.get(k).status == "sent")

  // packages/notify/README.md "each person gets at most one message per send" and "replicas may
  // overlap safely: a delivery id is recorded once"; scheduler.ts "never sends two";
  // deploy/backend/backend.ts. An inbox item is in at most one scheduler delivery (and so in
  // at most one text). Was SD-150; holds since a66f44e (recordDelivery refuses a notified item).
  val oneNotifyTextPerItem: bool =
    SUBJECTS.forall(s => ntf.keys().filter(k => k.contains(s)).size() <= 1)
    and SUBJECTS.forall(s => sentRows.filter(k => k.contains(s)).size() <= 1)

  // service.ts "already delivered ... nothing texts them again"; scheduler.ts
  // recordSent "the scheduler never texts it again". An item made from a Network text is never in a
  // scheduler delivery. Was SD-151; holds since 472cecb (addDelivered is one transaction).
  val noRepeatOfNetworkText: bool =
    ntf.keys().forall(k => k.forall(s => not(TEXTS.contains(s))))
    and TEXTS.forall(t => not(items.get(t).exists) or items.get(t).notified == "net")

  val refusedNotCounted: bool =
    ntf.keys().forall(k => {
      val d = ntf.get(k)
      if (not(queue.keys().contains(k))) d.outcome == "open"
      else {
        val q = queue.get(k)
        if (q.status == "sent") d.outcome != "unsent" and d.counts == q.proactive
        else if (q.status == "queued" or d.outcome == "open") d.outcome == "open" and d.counts == q.proactive
        else d.outcome == "unsent" and not(d.counts)
      }
    })

  val refusedItemsStayReadable: bool =
    queue.keys().filter(k => queue.get(k).status.in(Set("refused", "expired", "obsolete", "dropped"))).forall(k =>
      k.forall(s => ms.get(subjApp(s)) == "removed" or
        (items.get(s).exists and items.get(s).notified == "ntf" and not(pending.contains(s)))))

  val refusedItemsStayPending: bool =
    SUBJECTS.forall(s => not(items.get(s).exists and not(items.get(s).seen) and items.get(s).notified == "ntf"
      and queue.keys().filter(k => k.contains(s)).forall(k => queue.get(k).status.in(Set("refused", "expired")))
      and queue.keys().exists(k => k.contains(s))))

  // scheduler.ts and PRD 32.9: at most weeklyCap counting scheduler texts in 7 days.
  // Was the SD-150 residual found by this model after a66f44e: r1 plans {3}; item 4 arrives; r2 plans
  // {3,4}; r1 records {3}; r2's re-read keeps {4} and the rebuilt plan was recorded with no new cap
  // check. Holds since recordDelivery checks the cap under a lock of the person (replicaRebuildCapTest;
  // packages/notify/test/wiring.test.ts "SD-150").
  val schedulerRespectsCap: bool =
    sentRows.filter(k => queue.get(k).proactive).size() <= CAP

  // scheduler.ts: paused or held, only requested items go out; AGENTS.md per-app consent.
  // No proactive item of a paused app goes out in a scheduler text.
  val pausedAppGetsNoProactive: bool =
    sentRows.forall(k => not(queue.get(k).pausedLeak))

  // surface.ts: a surface whose links went unused twice drops out "until the member uses it
  // again". After a use, the surface is not dropped.
  val droppedSurfaceReturnsOnUse: bool =
    not(sig.usedWhileDropped) or (sig.streak == 0 and (sig.active implies claudeUsable))

  // retention.sql: "Preserve them for another live or pending (invited) membership".
  // Signals that existed are gone only when every membership is removed. Was SD-341; holds since 428e246.
  val signalsKeptForPending: bool =
    not(sig.everCreated and not(sig.exists) and APPS.exists(a => ms.get(a) != "removed"))

  // packages/notify/README.md "every event becomes one inbox item". Each projected Network text has
  // its own inbox item. Was SD-303 (the dedupe-key part, NT-5); holds since 893944f.
  val everyNetworkTextInInbox: bool =
    TEXTS.forall(t => not(net.get(t).projected and ms.get(subjApp(t)) != "removed")
      or (items.get(t).exists and items.get(t).text == t))

  val notifySafety: bool = and {
    oneNotifyTextPerItem,
    noRepeatOfNetworkText,
    schedulerRespectsCap,
    pausedAppGetsNoProactive,
    refusedNotCounted,
    refusedItemsStayReadable,
    droppedSurfaceReturnsOnUse,
    signalsKeptForPending,
    everyNetworkTextInInbox,
  }

  // ================================================================================================
  // Part B: Capital
  // ================================================================================================

  pure val MEMBERS = Set("a", "b", "c")
  pure val MEMBERS_SORTED = ["a", "b", "c"]
  pure val TMAX = 3
  // Amounts in tenths of NC (packages/capital/src/config.ts, the default `credit`): attendance 2, feedback 0.5, help 3, vouch 10.
  pure val ATTEND = 20
  pure val FEEDBACK = 5
  pure val HELP = 30
  pure val VOUCH = 100

  // One CapitalEvent. id = `${typ}:${key}` (network.ts emit). member: the event's `member` field
  // (helper events use it for the recipient). other: vouchedBy or helper. others: with,
  // counterparts and confirmers. flag: adult age (member_joined, age_updated), useful
  // (help_confirmed), or confirmedBy = with (value_received).
  type Ev = { typ: str, key: str, t: int, member: str, other: str, others: Set[str], flag: bool }

  type MRec = { known: bool, eligible: bool, vouchedBy: str, activated: bool, valueIn: bool, vouchCredited: bool }
  type PRec = { exists: bool, resolved: bool, attended: bool, feedback: bool }
  type HRec = { exists: bool, helper: str, recipient: str, resolved: bool }
  // A ledger entry. `peer` is the counterpart of a help credit (its recipient), "" otherwise.
  type Entry = { member: str, cat: str, amount: int, peer: str }
  // The CapitalLedger state (ledger.ts), abstracted.
  type Ledger = { members: str -> MRec, plans: str -> PRec, help: HRec, entries: List[Entry],
                  seen: Set[(str, str)], lastT: int, rejects: int }

  pure val NO_M: MRec = { known: false, eligible: false, vouchedBy: "", activated: false, valueIn: false, vouchCredited: false }
  pure val NO_P: PRec = { exists: false, resolved: false, attended: false, feedback: false }
  pure val NO_H: HRec = { exists: false, helper: "", recipient: "", resolved: false }
  pure val EMPTY_LEDGER: Ledger = { members: MEMBERS.mapBy(_ => NO_M), plans: MEMBERS.mapBy(_ => NO_P), help: NO_H,
                                    entries: [], seen: Set(), lastT: -1, rejects: 0 }

  pure def eligibleIn(L: Ledger, m: str): bool = L.members.get(m).known and L.members.get(m).eligible

  // credit (ledger.ts credit) with multipliers fixed at 1: only an eligible member earns.
  pure def credit(L: Ledger, m: str, cat: str, amount: int, peer: str): Ledger =
    if (eligibleIn(L, m)) { ...L, entries: L.entries.append({ member: m, cat: cat, amount: amount, peer: peer }) } else L

  pure def balance(L: Ledger, m: str): int =
    L.entries.foldl(0, (s, e) => if (e.member == m) s + e.amount else s)

  pure def hasCredit(L: Ledger, m: str, cat: str): bool =
    L.entries.foldl(false, (b, e) => b or (e.member == m and e.cat == cat))

  // tiesOf (ledger.ts): members tied to `v` by member-controlled credits in either
  // direction. In the model the only member-controlled credit is help (the plan is an engine intro,
  // so its attendance is not pair-chosen). SD-350 fix 5781195: the window is
  // controlledPairWindowDays (90 days); the model's four time points are all inside it.
  pure def tied(L: Ledger, v: str, w: str): bool =
    L.entries.foldl(false, (b, e) => b or (e.cat == "help" and ((e.member == v and e.peer == w) or (e.member == w and e.peer == v))))

  // tryVouchCredit (ledger.ts).
  pure def tryVouch(L: Ledger, m: str): Ledger = {
    val r = L.members.get(m)
    if (r.vouchedBy == "" or r.vouchCredited or not(r.eligible) or not(r.activated) or not(r.valueIn)) L
    else if (not(eligibleIn(L, r.vouchedBy))) L
    else {
      val L2 = credit(L, r.vouchedBy, "vouch", VOUCH, "")
      { ...L2, members: L2.members.set(m, { ...r, vouchCredited: true }) }
    }
  }

  // The switch in record (ledger.ts), for the event types the model emits.
  pure def applyEv(L: Ledger, e: Ev): Ledger =
    if (e.typ == "member_joined") {
      if (L.members.get(e.member).known) L
      else { ...L, members: L.members.set(e.member, { ...NO_M, known: true, eligible: e.flag,
               vouchedBy: if (e.other == e.member) "" else e.other }) }
    } else if (e.typ == "age_updated") {
      // ledger.ts: eligibility follows the current age.
      val r = L.members.get(e.member)
      if (not(r.known)) L else { ...L, members: L.members.set(e.member, { ...r, eligible: e.flag }) }
    } else if (e.typ == "member_activated") {
      val r = L.members.get(e.member)
      if (not(r.known)) L else tryVouch({ ...L, members: L.members.set(e.member, { ...r, activated: true }) }, e.member)
    } else if (e.typ == "value_received") {
      val r = L.members.get(e.member)
      val providers = e.others.filter(w => w != r.vouchedBy and w != e.member and not(tied(L, r.vouchedBy, w)) and eligibleIn(L, w))
      // confirmed = providers in confirmedBy (ledger.ts); no organizer check-in in the model.
      val confirmed = if (e.flag) providers else Set()
      if (not(r.known) or r.vouchedBy == "" or r.valueIn) L
      else if (providers == Set() or confirmed == Set()) L
      else tryVouch({ ...L, members: L.members.set(e.member, { ...r, valueIn: true }) }, e.member)
    } else if (e.typ == "plan_accepted") {
      if (L.plans.get(e.member).exists) L else { ...L, plans: L.plans.set(e.member, { ...NO_P, exists: true }) }
    } else if (e.typ == "plan_attended") {
      val p = L.plans.get(e.member)
      val confirmers = e.others.filter(x => x != e.member and eligibleIn(L, x))
      if (not(p.exists) or p.resolved) L
      else if (confirmers == Set()) { ...L, plans: L.plans.set(e.member, { ...p, resolved: true }) }
      else {
        val L2 = credit(L, e.member, "attendance", ATTEND, "")
        { ...L2, plans: L2.plans.set(e.member, { ...p, resolved: true, attended: eligibleIn(L, e.member) }) }
      }
    } else if (e.typ == "feedback_given") {
      val p = L.plans.get(e.member)
      if (not(p.exists) or not(p.attended) or p.feedback) L
      else { ...credit(L, e.member, "feedback", FEEDBACK, ""), plans: L.plans.set(e.member, { ...p, feedback: true }) }
    } else if (e.typ == "help_given") {
      if (e.other == e.member or L.help.exists) L
      else { ...L, help: { exists: true, helper: e.other, recipient: e.member, resolved: false } }
    } else if (e.typ == "help_confirmed") {
      val h = L.help
      if (not(h.exists) or h.resolved or h.recipient != e.member) L
      else {
        val L2 = { ...L, help: { ...h, resolved: true } }
        if (not(e.flag) or not(eligibleIn(L2, h.recipient))) L2 else credit(L2, h.helper, "help", HELP, h.recipient)
      }
    } else L

  // record (ledger.ts): idempotent by id, refuses an event older than lastT.
  pure def accepts(L: Ledger, e: Ev): bool = L.seen.contains((e.typ, e.key)) or e.t >= L.lastT
  pure def record(L: Ledger, e: Ev): Ledger =
    if (L.seen.contains((e.typ, e.key))) L
    else if (e.t < L.lastT) { ...L, rejects: L.rejects + 1 }
    else applyEv({ ...L, seen: L.seen.union(Set((e.typ, e.key))), lastT: e.t }, e)

  pure def recordAll(L: Ledger, es: List[Ev]): Ledger = es.foldl(L, (acc, e) => record(acc, e))

  // SD-153 fix 777711f: a restart replays network.capital_events `order by seq` (migration 0075),
  // the insert order, which is the emit order. The stored events are a list in seq order.
  pure def replay(S: List[Ev]): Ledger = recordAll(EMPTY_LEDGER, S)

  // What a restart must keep (ledger.ts): balances, eligibility, vouch and plan state.
  pure def view(L: Ledger): { bal: str -> int, members: str -> MRec, plans: str -> PRec, help: HRec } =
    { bal: MEMBERS.mapBy(m => balance(L, m)), members: L.members, plans: L.plans, help: L.help }

  pure def names(e: Ev, m: str): bool = e.member == m or e.other == m or e.others.contains(m)
  pure def ids(S: List[Ev]): Set[(str, str)] = S.foldl(Set(), (acc, e) => acc.union(Set((e.typ, e.key))))
  pure def store(S: List[Ev], es: List[Ev]): List[Ev] =
    es.foldl(S, (acc, e) => if (ids(acc).contains((e.typ, e.key))) acc else acc.append(e))

  // The Network's own view of a member (network.ts MemberState), the part that drives emits.
  // A single feedback reply can carry separate worthwhile and explicit attendance facts.
  type NetM = { joined: bool, minor: bool, activated: bool, invitedBy: str, left: bool, gaveFeedback: bool,
                saidGood: bool, confirmedRoster: bool, gotValue: bool }
  type NetC = { m: str -> NetM, plan: Set[str], planDone: bool, helpDone: bool }
  pure val NO_NETM: NetM = { joined: false, minor: false, activated: false, invitedBy: "", left: false, gaveFeedback: false,
                            saidGood: false, confirmedRoster: false, gotValue: false }
  pure val NET0: NetC = { m: MEMBERS.mapBy(_ => NO_NETM), plan: Set(), planDone: false, helpDone: false }

  var mem: Ledger
  var published: Ledger
  var unit: List[Ev]
  var pg: List[Ev]
  // Ghost: every event any unit ever committed (pg before forget deletes rows), in seq order.
  var pgAll: List[Ev]
  // The Network state in memory and the last committed state (runStored reloads on a failed unit).
  var netc: NetC
  var netCommitted: NetC
  var now: int
  var clockSteppedBack: bool
  var forgotten: Set[str]
  var aborted: bool
  var restarts: int

  pure def ev(typ: str, key: str, t: int, member: str, other: str, others: Set[str], flag: bool): Ev =
    { typ: typ, key: key, t: t, member: member, other: other, others: others, flag: flag }

  pure def planKey(m: str): str = if (m == "a") "o1a" else if (m == "b") "o1b" else "o1c"

  action emit(es: List[Ev], n2: NetC): bool = all {
    published' = published,
    mem' = recordAll(mem, es),
    unit' = unit.concat(es.select(e => accepts(mem, e))),
    netc' = n2,
    pg' = pg, pgAll' = pgAll, netCommitted' = netCommitted, now' = now, clockSteppedBack' = clockSteppedBack,
    forgotten' = forgotten, aborted' = aborted, restarts' = restarts,
  }

  def live(m: str): bool = netc.m.get(m).joined and not(netc.m.get(m).left)

  // Join with a known age (ledgerJoined, network.ts ledgerJoined): a member treated as a minor is
  // sent with age null, so the ledger stores them as not eligible.
  action cJoin(m: str, adult: bool, inviter: str): bool = all {
    not(netc.m.get(m).joined), not(m.in(forgotten)),
    inviter == "" or (live(inviter) and not(netc.m.get(inviter).minor) and inviter != m),
    emit([ev("member_joined", m, now, m, inviter, Set(), adult)],
         { ...netc, m: netc.m.set(m, { ...NO_NETM, joined: true, minor: not(adult), invitedBy: inviter }) }),
  }

  // Onboarding done (activate, network.ts activate): adults only, once.
  action cActivate(m: str): bool = all {
    live(m), not(netc.m.get(m).minor), not(netc.m.get(m).activated),
    emit([ev("member_activated", m, now, m, "", Set(), false)],
         { ...netc, m: netc.m.set(m, { ...netc.m.get(m), activated: true }) }),
  }

  // The Network learns the member is a minor (a stated age of 16, a minor signal, a report, the
  // record; network.ts). It sets m.minor and drops the member. SD-049 fix
  // f3f09b7: ledgerAge emits age_updated with age null for a member the ledger knows. The key is
  // `${id}:minor:${now}`; the model flips a member to minor at most once, so the key is the member.
  action cLearnMinor(m: str): bool = all {
    live(m), not(netc.m.get(m).minor),
    emit([ev("age_updated", m, if (now < mem.lastT) mem.lastT else now, m, "", Set(), false)],
         { ...netc, m: netc.m.set(m, { ...netc.m.get(m), minor: true }) }),
  }

  // The reveal of a two-person plan (network.ts reveal): plan_accepted for each.
  action cPlanAccept(m1: str, m2: str): bool = all {
    m1 != m2, netc.plan == Set(),
    live(m1), live(m2), not(netc.m.get(m1).minor), not(netc.m.get(m2).minor),
    emit(MEMBERS_SORTED.select(p => p == m1 or p == m2).foldl([], (acc, p) => acc.append(ev("plan_accepted", planKey(p), now, p, "", Set(), false))),
         { ...netc, plan: Set(m1, m2) }),
  }

  // The exact member reply during open settlement records facts without value credit.
  action cGiveFeedback(m: str, worthwhile: bool, confirmedRoster: bool): bool = all {
    netc.plan.contains(m), not(netc.planDone), live(m), not(netc.m.get(m).gaveFeedback),
    emit([], { ...netc, m: netc.m.set(m, { ...netc.m.get(m), gaveFeedback: true, saidGood: worthwhile,
                                         confirmedRoster: confirmedRoster }) }),
  }

  pure def planConfirmers(n: NetC, m: str): Set[str] = n.plan.exclude(Set(m)).filter(p => n.m.get(p).confirmedRoster)
  pure def settledWorthwhileValue(n: NetC, m: str): bool = n.m.get(m).saidGood and planConfirmers(n, m) != Set()

  // This successful plan trace assumes both attended. The value event has the exact other
  // participant who confirmed the meeting. A worthwhile report alone cannot produce it.
  action cFinalize: bool = all {
    netc.plan != Set(), not(netc.planDone),
    netc.plan.forall(p => live(p) and not(netc.m.get(p).minor)),
    emit(MEMBERS_SORTED.select(p => netc.plan.contains(p)).foldl([], (acc, p) => {
           val base = if (settledWorthwhileValue(netc, p)) acc.append(ev("value_received", planKey(p), now, p, "", planConfirmers(netc, p), true)) else acc
           val attended = base.append(ev("plan_attended", planKey(p), now, p, "", netc.plan.exclude(Set(p)), false))
           if (netc.m.get(p).gaveFeedback) attended.append(ev("feedback_given", planKey(p), now, p, "", Set(), false)) else attended
         }),
         { ...netc, planDone: true,
           m: MEMBERS.mapBy(p => if (netc.plan.contains(p) and settledWorthwhileValue(netc, p)) { ...netc.m.get(p), gotValue: true } else netc.m.get(p)) }),
  }

  // helpFeedback (network.ts helpFeedback): help_given then help_confirmed, same t, useful.
  action cHelp(helper: str, recipient: str): bool = all {
    helper != recipient, not(netc.helpDone),
    live(helper), live(recipient), not(netc.m.get(helper).minor), not(netc.m.get(recipient).minor),
    emit([ev("help_given", "o2", now, recipient, helper, Set(), false),
          ev("help_confirmed", "o2", now, recipient, "", Set(), true)],
         { ...netc, helpDone: true }),
  }

  action cCommit: bool = all {
    unit != [] or netc != netCommitted,
    pg' = store(pg, unit), pgAll' = store(pgAll, unit),
    unit' = [], netCommitted' = netc,
    published' = mem,
    mem' = mem, netc' = netc, now' = now, clockSteppedBack' = clockSteppedBack, forgotten' = forgotten,
    aborted' = aborted, restarts' = restarts,
  }

  action cAbort: bool = all {
    unit != [] or netc != netCommitted,
    unit' = [], netc' = netCommitted, aborted' = true,
    published' = published,
    mem' = replay(pg), pg' = pg, pgAll' = pgAll, netCommitted' = netCommitted, now' = now,
    clockSteppedBack' = clockSteppedBack, forgotten' = forgotten, restarts' = restarts,
  }

  pure def eraseMember(events: List[Ev], m: str): List[Ev] =
    events.foldl([], (kept, e) =>
      if (e.typ == "member_joined" and e.member != m and e.other == m) kept.append({ ...e, other: "" })
      else if (names(e, m)) kept else kept.append(e))

  action cForget(m: str): bool = all {
    unit == [], netc == netCommitted, live(m),
    pg' = eraseMember(pg, m),
    netc' = { ...netc, m: netc.m.set(m, { ...netc.m.get(m), left: true }) },
    netCommitted' = { ...netc, m: netc.m.set(m, { ...netc.m.get(m), left: true }) },
    forgotten' = forgotten.union(Set(m)),
    published' = replay(eraseMember(pg, m)),
    mem' = replay(eraseMember(pg, m)), unit' = unit, pgAll' = pgAll, now' = now, clockSteppedBack' = clockSteppedBack,
    aborted' = aborted, restarts' = restarts,
  }

  // Process restart (runtime.ts): the ledger replays the stored events `order by seq`.
  action cRestart: bool = all {
    restarts < 2,
    published' = replay(pg),
    mem' = replay(pg), unit' = [], netc' = netCommitted, restarts' = restarts + 1,
    pg' = pg, pgAll' = pgAll, netCommitted' = netCommitted, now' = now, clockSteppedBack' = clockSteppedBack,
    forgotten' = forgotten, aborted' = aborted,
  }

  // The Clock (wall time). It can step back once (NTP): a bounded skew oracle.
  action cTick: bool = all {
    now < TMAX, now' = now + 1,
    published' = published,
    mem' = mem, unit' = unit, pg' = pg, pgAll' = pgAll, netc' = netc, netCommitted' = netCommitted,
    clockSteppedBack' = clockSteppedBack, forgotten' = forgotten, aborted' = aborted, restarts' = restarts,
  }
  action cClockBack: bool = all {
    now > 0, not(clockSteppedBack), now' = now - 1, clockSteppedBack' = true,
    published' = published,
    mem' = mem, unit' = unit, pg' = pg, pgAll' = pgAll, netc' = netc, netCommitted' = netCommitted,
    forgotten' = forgotten, aborted' = aborted, restarts' = restarts,
  }

  // ------------------------------------------------------------------------------------------------
  // Invariants (Part B)

  // AGENTS.md age policy and decision 1 (minors are never matched, except a teen friendship item under
  // teenFriendAgeRule, which is not in this model; the ledger keeps a minor out); PRD 39.2.6 "under-18s excluded";
  // ledger.ts: "a member found to be a minor stops accruing now". A member the
  // Network treats as a minor is not eligible in the ledger.
  val noMinorEligible: bool =
    MEMBERS.forall(m => not(netc.m.get(m).minor and eligibleIn(mem, m))
      and not(netCommitted.m.get(m).minor and eligibleIn(published, m)))

  val replayEqualsLive: bool =
    view(replay(pg)) == view(published) and (unit == [] implies view(published) == view(mem))

  val forgetKeepsOtherJoins: bool = {
    val committed = ids(pgAll)
    val retained = replay(pg)
    MEMBERS.forall(m => m.in(forgotten) or committed.contains(("member_joined", m)) == retained.members.get(m).known)
  }

  val forgetKeepsOthers: bool = {
    val after = replay(pg)
    val before = replay(pgAll)
    MEMBERS.forall(m => m.in(forgotten) or (balance(after, m) == balance(before, m) and after.members.get(m) == before.members.get(m)))
  }

  // PRD 39.2.2: the voucher earns when the invitee is active and gets value from a member other than
  // the voucher (and not from the voucher's close circle, SD-350) inside 30 days, with no safety flag.
  // SD-154: value_received uses the other attendee's factual confirmation at settlement. The rule is checked on traces
  // where the ledger saw every event: no failed unit, no clock step back (the ledger refuses events,
  // SD-156 design), and no restart after a forget (SD-155).
  val vouchCreditFollowsValue: bool =
    aborted or clockSteppedBack or (restarts > 0 and forgotten != Set()) or
    MEMBERS.forall(m => {
      val n = netc.m.get(m)
      val r = mem.members.get(m)
      val v = n.invitedBy
      not(n.gotValue and v != "" and r.activated and eligibleIn(mem, m) and eligibleIn(mem, v)
          and planConfirmers(netc, m).exists(w => w != v and eligibleIn(mem, w) and not(tied(mem, v, w))))
      or r.vouchCredited
    })

  val capitalSafety: bool = and {
    noMinorEligible,
    forgetKeepsOtherJoins,
    replayEqualsLive,
    vouchCreditFollowsValue,
  }

  val safety: bool = notifySafety and capitalSafety

  // ================================================================================================
  // Machine

  action notifyInit(slopState: str): bool = all {
    items' = SUBJECTS.mapBy(_ => NO_ITEM),
    net' = TEXTS.mapBy(_ => { sent: false, proactive: false, projected: false }),
    netDel' = TEXTS.mapBy(_ => false),
    netDelCounts' = TEXTS.mapBy(_ => false),
    ntf' = Map(),
    queue' = Map(),
    rep' = REPLICAS.mapBy(_ => IDLE),
    sig' = { exists: false, everCreated: false, active: false, streak: 0, usedWhileDropped: false },
    ms' = Map("ntwrk" -> "active", "slop" -> slopState),
    paused' = APPS.mapBy(_ => false),
  }

  action capitalInit: bool = all {
    published' = EMPTY_LEDGER,
    mem' = EMPTY_LEDGER, unit' = [], pg' = [], pgAll' = [], netc' = NET0, netCommitted' = NET0,
    now' = 0, clockSteppedBack' = false, forgotten' = Set(), aborted' = false, restarts' = 0,
  }

  // The two parts share no state. The simulator runs one part per trace, so that a random trace
  // reaches deep states of the part it runs; Apalache explores both values.
  var part: str

  action initWith(p: str, slopState: str): bool = all { notifyInit(slopState), capitalInit, part' = p }

  // The slop membership starts active or invited (open join, eliza.app entry).
  action init = {
    nondet p = Set("notify", "capital").oneOf()
    nondet slopState = Set("active", "invited").oneOf()
    initWith(p, slopState)
  }

  action notifyUnchanged: bool = all {
    items' = items, net' = net, netDel' = netDel, netDelCounts' = netDelCounts, ntf' = ntf, queue' = queue,
    rep' = rep, sig' = sig, ms' = ms, paused' = paused, part' = part,
  }
  action capitalUnchanged: bool = all {
    published' = published,
    mem' = mem, unit' = unit, pg' = pg, pgAll' = pgAll, netc' = netc, netCommitted' = netCommitted,
    now' = now, clockSteppedBack' = clockSteppedBack, forgotten' = forgotten, aborted' = aborted, restarts' = restarts,
    part' = part,
  }

  // Every non-empty set of subjects: a queue key or a delivery key.
  pure val KEYS = SUBJECTS.powerset().exclude(Set(Set()))

  action notifyStep: bool = {
    nondet t = TEXTS.oneOf()
    nondet s = ADDED.oneOf()
    nondet b = Set(true, false).oneOf()
    nondet r = REPLICAS.oneOf()
    nondet target = Set("imessage", "claude").oneOf()
    nondet app = APPS.oneOf()
    nondet surface = Set("claude", "web").oneOf()
    nondet endStatus = Set("refused", "expired", "obsolete").oneOf()
    nondet k = KEYS.oneOf()
    any {
      netSend(t, b),
      projRecord(t),
      notifyAdd(s, b),
      plan(r, target),
      reread(r, target),
      recordDelivery(r),
      enqueue(r),
      crash(r),
      queueSend(k),
      queueEnd(k, endStatus),
      readApp(app, surface),
      redeem(k),
      sweepOne(k),
      setActive(b),
      setPaused(app, b),
      acceptInvite(app),
      leave(app),
    }
  }

  action capitalStep: bool = {
    nondet m = MEMBERS.oneOf()
    nondet m2 = MEMBERS.oneOf()
    nondet inviter = Set("", "a", "b", "c").oneOf()
    nondet adult = Set(true, false).oneOf()
    nondet worthwhile = Set(true, false).oneOf()
    nondet factual = Set(true, false).oneOf()
    any {
      cJoin(m, adult, inviter),
      cActivate(m),
      cLearnMinor(m),
      cPlanAccept(m, m2),
      cGiveFeedback(m, worthwhile, factual),
      cFinalize,
      cHelp(m, m2),
      cCommit,
      cAbort,
      cForget(m),
      cRestart,
      cTick,
      cClockBack,
    }
  }

  // One part alone, for `quint verify --init initNotify --step stepNotify` (shorter counterexamples).
  action initNotify = { nondet slopState = Set("active", "invited").oneOf() initWith("notify", slopState) }
  action stepNotify = all { notifyStep, capitalUnchanged }
  action initCapital = initWith("capital", "active")
  action stepCapital = all { capitalStep, notifyUnchanged }

  action step = any {
    all { part == "notify", notifyStep, capitalUnchanged },
    all { part == "capital", capitalStep, notifyUnchanged },
  }

  // ================================================================================================
  // Witnesses: each is the negation of a state that must be reachable (quint/README.md rule 4).

  // A scheduler text (a digest of Notifier.add items) is planned, recorded and sent.
  val witness_digestSent: bool = sentRows == Set()
  // A Network text is projected into the inbox as already delivered.
  val witness_networkTextProjected: bool = not(TEXTS.exists(t => net.get(t).projected and netDel.get(t)))
  // A link to the assistant goes unused and the sweep records it against the surface.
  val witness_assistantLinkIgnored: bool = sig.streak < 1
  // A plan attended gives one attendance credit.
  val witness_attendanceCredited: bool = not(MEMBERS.exists(m => hasCredit(mem, m, "attendance")))
  // A confirmed help round credits the helper.
  val witness_helpCredited: bool = not(MEMBERS.exists(m => hasCredit(mem, m, "help")))
  // A member found to be a minor stops being eligible in the ledger (SD-049 fix).
  val witness_minorExcluded: bool = not(MEMBERS.exists(m => netc.m.get(m).minor and mem.members.get(m).known and not(mem.members.get(m).eligible) and mem.seen.contains(("age_updated", m))))
  // A restart replays stored events.
  val witness_restartWithEvents: bool = not(restarts > 0 and pg != [] and mem.seen != Set())

  // ================================================================================================
  // Run tests: concrete traces from the code and the tests.

  // packages/network/service/service.ts and tests/e2e/notify.e2e.test.ts: a delivered send
  // becomes one item with delivery net:<id>, and the scheduler has nothing to send.
  run projectionRecordsTest =
    initWith("notify", "active")
      .then(all { netSend(1, true), capitalUnchanged })
      .then(all { projRecord(1), capitalUnchanged })
      .expect(and { items.get(1).notified == "net", netDel.get(1), pending == Set(), safety })

  // SD-151 (fixed, 472cecb; packages/notify/test/notify-delivery.integration.test.ts "SD-151 a
  // Network text whose record fails half way is never texted again by the scheduler"). The item and
  // its net: delivery are one transaction, so after the projection nothing is pending and no
  // replica can plan; before the projection there is no item at all.
  run projectionAtomicTest =
    initWith("notify", "active")
      .then(all { netSend(1, false), capitalUnchanged })
      .expect(and { not(items.get(1).exists), pending == Set() })
      .then(all { projRecord(1), capitalUnchanged })
      .expect(and { items.get(1).notified == "net", pending == Set(), noRepeatOfNetworkText })
      .then(all { plan("r1", "imessage"), capitalUnchanged })
      .fail()

  // SD-150 (fixed, a66f44e; notify-delivery.integration.test.ts "SD-150 two scheduler replicas that
  // overlap never put one item in two texts"). r1 plans {3}; item 4 arrives; r2 plans {3,4}; both
  // re-reads see 3 unnotified; r1 records {3}; r2's recordDelivery finds 3 notified and records
  // nothing, so dispatch cancels it. Item 4 stays pending for the next tick.
  run replicaOverlapTest =
    initWith("notify", "active")
      .then(all { notifyAdd(3, false), capitalUnchanged })
      .then(all { plan("r1", "imessage"), capitalUnchanged })
      .then(all { notifyAdd(4, false), capitalUnchanged })
      .then(all { plan("r2", "imessage"), capitalUnchanged })
      .then(all { reread("r1", "imessage"), capitalUnchanged })
      .then(all { reread("r2", "imessage"), capitalUnchanged })
      .then(all { recordDelivery("r1"), capitalUnchanged })
      .then(all { recordDelivery("r2"), capitalUnchanged })
      .expect(and { rep.get("r2").phase == "idle", ntf.keys() == Set(Set(3)), pending == Set(4) })
      .then(all { enqueue("r1"), capitalUnchanged })
      .then(all { queueSend(Set(3)), capitalUnchanged })
      .expect(and { oneNotifyTextPerItem, schedulerRespectsCap, safety })

  // SD-150 cap part (fixed): r2's re-read runs after r1's record, so dispatch rebuilds r2's plan
  // with {4}; the record refuses it because r1's counting digest used the cap of 1. Item 4 stays pending.
  run replicaRebuildCapTest =
    initWith("notify", "active")
      .then(all { notifyAdd(3, false), capitalUnchanged })
      .then(all { plan("r1", "imessage"), capitalUnchanged })
      .then(all { notifyAdd(4, false), capitalUnchanged })
      .then(all { plan("r2", "imessage"), capitalUnchanged })
      .then(all { reread("r1", "imessage"), capitalUnchanged })
      .then(all { recordDelivery("r1"), capitalUnchanged })
      .then(all { reread("r2", "imessage"), capitalUnchanged })
      .expect(rep.get("r2").items == Set(4))
      .then(all { recordDelivery("r2"), capitalUnchanged })
      .expect(and { rep.get("r2").phase == "idle", ntf.keys() == Set(Set(3)), pending == Set(4) })
      .then(all { enqueue("r1"), capitalUnchanged })
      .then(all { queueSend(Set(3)), capitalUnchanged })
      .expect(and { oneNotifyTextPerItem, schedulerRespectsCap, safety })

  run refusedDigestLeavesReadableItemTest =
    initWith("notify", "active")
      .then(all { setActive(true), capitalUnchanged })
      .then(all { notifyAdd(3, false), capitalUnchanged })
      .then(all { plan("r1", "claude"), capitalUnchanged })
      .then(all { reread("r1", "claude"), capitalUnchanged })
      .then(all { recordDelivery("r1"), capitalUnchanged })
      .then(all { enqueue("r1"), capitalUnchanged })
      .then(all { queueEnd(Set(3), "refused"), capitalUnchanged })
      .expect(and { capCount == 1, sig.streak == 0, safety })
      .then(all { sweepOne(Set(3)), capitalUnchanged })
      .expect(and { capCount == 0, sig.streak == 0, not(items.get(3).seen), not(refusedItemsStayPending), pending == Set(), safety })
      .then(all { readApp("ntwrk", "web"), capitalUnchanged })
      .expect(and { items.get(3).seen, capCount == 0, safety })
      .then(all { notifyAdd(4, false), capitalUnchanged })
      .then(all { plan("r2", "imessage"), capitalUnchanged })
      .expect(rep.get("r2").items == Set(4))

  run unresolvedDigestRetainsReservationTest =
    initWith("notify", "active")
      .then(all { notifyAdd(3, false), capitalUnchanged })
      .then(all { plan("r1", "imessage"), capitalUnchanged })
      .then(all { reread("r1", "imessage"), capitalUnchanged })
      .then(all { recordDelivery("r1"), capitalUnchanged })
      .then(all { enqueue("r1"), capitalUnchanged })
      .expect(and { capCount == 1, ntf.get(Set(3)).outcome == "open", safety })
      .then(all { sweepOne(Set(3)), capitalUnchanged })
      .fail()

  run pausedSlopViaNtwrkTest =
    initWith("notify", "active")
      .then(all { notifyAdd(4, false), capitalUnchanged })
      .then(all { plan("r1", "imessage"), capitalUnchanged })
      .then(all { setPaused("slop", true), capitalUnchanged })
      .then(all { reread("r1", "imessage"), capitalUnchanged })
      .expect(and { rep.get("r1").phase == "idle", pending == Set(4), capCount == 0, safety })

  run pausedMixedDigestTest =
    initWith("notify", "active")
      .then(all { notifyAdd(3, true), capitalUnchanged })
      .then(all { notifyAdd(4, false), capitalUnchanged })
      .then(all { setPaused("slop", true), capitalUnchanged })
      .then(all { plan("r1", "imessage"), capitalUnchanged })
      .expect(rep.get("r1").items == Set(3))
      .then(all { reread("r1", "imessage"), capitalUnchanged })
      .then(all { recordDelivery("r1"), capitalUnchanged })
      .then(all { enqueue("r1"), capitalUnchanged })
      .then(all { queueSend(Set(3)), capitalUnchanged })
      .expect(and { sentRows == Set(Set(3)), pending == Set(4), capCount == 0, safety })
      .then(all { setPaused("slop", false), capitalUnchanged })
      .then(all { plan("r2", "imessage"), capitalUnchanged })
      .then(all { reread("r2", "imessage"), capitalUnchanged })
      .then(all { recordDelivery("r2"), capitalUnchanged })
      .then(all { enqueue("r2"), capitalUnchanged })
      .then(all { queueSend(Set(4)), capitalUnchanged })
      .expect(and { pausedAppGetsNoProactive, queue.get(Set(4)).via == "ntwrk", capCount == 1, safety })

  run requestedDuringPauseTest =
    initWith("notify", "active")
      .then(all { setPaused("ntwrk", true), capitalUnchanged })
      .then(all { setPaused("slop", true), capitalUnchanged })
      .then(all { notifyAdd(4, true), capitalUnchanged })
      .then(all { plan("r1", "imessage"), capitalUnchanged })
      .then(all { reread("r1", "imessage"), capitalUnchanged })
      .then(all { recordDelivery("r1"), capitalUnchanged })
      .then(all { enqueue("r1"), capitalUnchanged })
      .then(all { queueSend(Set(4)), capitalUnchanged })
      .expect(and { sentRows == Set(Set(4)), capCount == 0, safety })

  run invitedOriginAndPausedCarrierTest =
    initWith("notify", "invited")
      .then(all { notifyAdd(3, true), capitalUnchanged })
      .then(all { notifyAdd(4, false), capitalUnchanged })
      .then(all { plan("r1", "imessage"), capitalUnchanged })
      .expect(rep.get("r1").items == Set(3))
      .then(all { acceptInvite("slop"), capitalUnchanged })
      .then(all { plan("r2", "imessage"), capitalUnchanged })
      .expect(rep.get("r2").items == Set(3, 4))
      .then(all { setPaused("ntwrk", true), capitalUnchanged })
      .then(all { reread("r2", "imessage"), capitalUnchanged })
      .expect(and { rep.get("r2").items == Set(3), not(rep.get("r2").counts), safety })

  run pauseBeforeRecordTest =
    initWith("notify", "active")
      .then(all { notifyAdd(4, false), capitalUnchanged })
      .then(all { plan("r1", "imessage"), capitalUnchanged })
      .then(all { reread("r1", "imessage"), capitalUnchanged })
      .then(all { setPaused("slop", true), capitalUnchanged })
      .then(all { recordDelivery("r1"), capitalUnchanged })
      .expect(and { rep.get("r1").phase == "idle", pending == Set(4), capCount == 0, safety })

  run pauseAfterQueueTest =
    initWith("notify", "active")
      .then(all { notifyAdd(4, false), capitalUnchanged })
      .then(all { plan("r1", "imessage"), capitalUnchanged })
      .then(all { reread("r1", "imessage"), capitalUnchanged })
      .then(all { recordDelivery("r1"), capitalUnchanged })
      .then(all { enqueue("r1"), capitalUnchanged })
      .then(all { setPaused("slop", true), capitalUnchanged })
      .expect(and { capCount == 1, safety })
      .then(all { queueSend(Set(4)), capitalUnchanged })
      .fail()

  // SD-303 (dedupe-key part fixed, 893944f; packages/network/test/notify-inbox.integration.test.ts
  // "SD-303 a second Network text about one opportunity becomes its own inbox item and counts
  // toward the cap"). Two proactive texts: two items, two counted net: deliveries.
  run twoTextsTwoItemsTest =
    initWith("notify", "active")
      .then(all { netSend(1, true), capitalUnchanged })
      .then(all { projRecord(1), capitalUnchanged })
      .then(all { netSend(2, true), capitalUnchanged })
      .then(all { projRecord(2), capitalUnchanged })
      .expect(and { items.get(1).text == 1, items.get(2).text == 2, capCount == 2, everyNetworkTextInInbox, safety })

  // SD-341 (fixed, 428e246; packages/platform/test/notify-signals-erasure.pg.test.ts "SD-341 leaving
  // one app keeps the signals of a person whose other membership is invited").
  run leaveKeepsInvitedSignalsTest =
    initWith("notify", "invited")
      .then(all { setActive(true), capitalUnchanged })
      .then(all { leave("ntwrk"), capitalUnchanged })
      .expect(and { sig.exists, signalsKeptForPending, safety })

  // capital: join a and b, a help round, commit. The live ledger credits the helper (3 NC). SD-153
  // (fixed, 777711f; packages/network/test/capital-ledger.integration.test.ts "SD-153 a restart
  // replays the stored ledger events in the order the ledger accepted them"): the replay in seq order
  // keeps the credit, and after a restart the balance is still 3 NC.
  run helpReplayTest =
    initWith("capital", "active")
      .then(all { cJoin("a", true, ""), notifyUnchanged })
      .then(all { cJoin("b", true, ""), notifyUnchanged })
      .then(all { cHelp("a", "b"), notifyUnchanged })
      .expect(and { balance(mem, "a") == HELP, balance(published, "a") == 0, replayEqualsLive })
      .then(all { cCommit, notifyUnchanged })
      .expect(and { balance(mem, "a") == HELP, balance(replay(pg), "a") == HELP, replayEqualsLive })
      .then(all { cRestart, notifyUnchanged })
      .expect(and { balance(mem, "a") == HELP, mem.rejects == 0, safety })

  // packages/network/test/service-platform.test.ts: join stores member_joined; leave deletes it.
  run joinThenLeaveTest =
    initWith("capital", "active")
      .then(all { cJoin("a", true, ""), notifyUnchanged })
      .then(all { cCommit, notifyUnchanged })
      .expect(pg.select(e => e.typ == "member_joined" and e.member == "a").length() == 1)
      .then(all { cForget("a"), notifyUnchanged })
      .expect(and { pg.select(e => names(e, "a")) == [], safety })

  // SD-049 (fixed, f3f09b7; capital-ledger.integration.test.ts "SD-049 an adult member who then
  // states a minor age stops being eligible in the ledger, live and after a restart").
  run minorLosesEligibilityTest =
    initWith("capital", "active")
      .then(all { cJoin("a", true, ""), notifyUnchanged })
      .then(all { cCommit, notifyUnchanged })
      .then(all { cLearnMinor("a"), notifyUnchanged })
      .expect(and { not(eligibleIn(mem, "a")), noMinorEligible })
      .then(all { cCommit, notifyUnchanged })
      .then(all { cRestart, notifyUnchanged })
      .expect(and { mem.members.get("a").known, not(eligibleIn(mem, "a")), noMinorEligible, safety })

  run minorAfterAbortTest =
    initWith("capital", "active")
      .then(all { cJoin("a", true, ""), notifyUnchanged })
      .then(all { cAbort, notifyUnchanged })
      .then(all { cJoin("a", false, ""), notifyUnchanged })
      .expect(and { netc.m.get("a").minor, not(eligibleIn(mem, "a")), noMinorEligible, safety })

  run minorClockBackTest =
    initWith("capital", "active")
      .then(all { cJoin("a", true, ""), notifyUnchanged })
      .then(all { cTick, notifyUnchanged })
      .then(all { cJoin("b", true, ""), notifyUnchanged })
      .then(all { cClockBack, notifyUnchanged })
      .then(all { cLearnMinor("a"), notifyUnchanged })
      .expect(and { mem.rejects == 0, unit.select(e => e.typ == "age_updated").length() == 1, not(eligibleIn(mem, "a")), safety })
      .then(all { cCommit, notifyUnchanged })
      .then(all { cRestart, notifyUnchanged })
      .expect(and { not(eligibleIn(mem, "a")), noMinorEligible, safety })

  // The invitee's worthwhile reply and the counterpart's factual reply earn the voucher once.
  run vouchCreditedTest =
    initWith("capital", "active")
      .then(all { cJoin("a", true, ""), notifyUnchanged })
      .then(all { cJoin("b", true, "a"), notifyUnchanged })
      .then(all { cJoin("c", true, ""), notifyUnchanged })
      .then(all { cActivate("b"), notifyUnchanged })
      .then(all { cPlanAccept("b", "c"), notifyUnchanged })
      .then(all { cGiveFeedback("b", true, false), notifyUnchanged })
      .then(all { cGiveFeedback("c", false, true), notifyUnchanged })
      .then(all { cFinalize, notifyUnchanged })
      .expect(and { mem.members.get("b").vouchCredited, balance(mem, "a") == VOUCH, vouchCreditFollowsValue })
      .then(all { cCommit, notifyUnchanged })
      .then(all { cRestart, notifyUnchanged })
      .expect(and { balance(mem, "a") == VOUCH, mem.rejects == 0, safety })

  // SD-350 (fixed, 5781195; packages/network/test/capital-ties.integration.test.ts "SD-350 a member
  // who helped the voucher 40 days ago does not earn the voucher the vouch credit"). c helped the
  // voucher a; a's invitee b then meets c, who confirms: no vouch credit.
  run tiedProviderNoVouchTest =
    initWith("capital", "active")
      .then(all { cJoin("a", true, ""), notifyUnchanged })
      .then(all { cJoin("c", true, ""), notifyUnchanged })
      .then(all { cHelp("c", "a"), notifyUnchanged })
      .then(all { cJoin("b", true, "a"), notifyUnchanged })
      .then(all { cActivate("b"), notifyUnchanged })
      .then(all { cPlanAccept("b", "c"), notifyUnchanged })
      .then(all { cGiveFeedback("b", true, false), notifyUnchanged })
      .then(all { cGiveFeedback("c", false, true), notifyUnchanged })
      .then(all { cFinalize, notifyUnchanged })
      .expect(and { netc.m.get("b").gotValue, not(mem.members.get("b").vouchCredited),
                    balance(mem, "a") == 0, balance(mem, "c") == HELP + ATTEND + FEEDBACK, safety })

  // SD-156 (fixed, 95c3d82; capital-ledger.integration.test.ts "SD-156 an event the live ledger
  // refuses (the wall clock stepped back) is not stored, so a restart does not accept it").
  run clockBackReplayTest =
    initWith("capital", "active")
      .then(all { cJoin("a", true, ""), notifyUnchanged })
      .then(all { cTick, notifyUnchanged })
      .then(all { cTick, notifyUnchanged })
      .then(all { cActivate("a"), notifyUnchanged })
      .then(all { cClockBack, notifyUnchanged })
      .then(all { cJoin("b", true, ""), notifyUnchanged })
      .then(all { cCommit, notifyUnchanged })
      .expect(and { mem.rejects == 1, not(mem.members.get("b").known), not(replay(pg).members.get("b").known), replayEqualsLive })
      .then(all { cRestart, notifyUnchanged })
      .expect(and { not(mem.members.get("b").known), safety })

  run eraseBeforeEarlierJoinTest =
    initWith("capital", "active")
      .then(all { cTick, notifyUnchanged })
      .then(all { cTick, notifyUnchanged })
      .then(all { cJoin("c", true, ""), notifyUnchanged })
      .then(all { cCommit, notifyUnchanged })
      .then(all { cForget("c"), notifyUnchanged })
      .then(all { cClockBack, notifyUnchanged })
      .then(all { cJoin("a", true, ""), notifyUnchanged })
      .then(all { cLearnMinor("a"), notifyUnchanged })
      .then(all { cCommit, notifyUnchanged })
      .expect(and { forgetKeepsOtherJoins, published.members.get("a").known, not(eligibleIn(published, "a")), safety })

  // SD-153 (second form, fixed): activate() emits member_joined then member_activated at one t.
  // The replay in seq order keeps the activation.
  run activateReplayTest =
    initWith("capital", "active")
      .then(all { cJoin("b", true, ""), notifyUnchanged })
      .then(all { cActivate("b"), notifyUnchanged })
      .then(all { cCommit, notifyUnchanged })
      .expect(and { mem.members.get("b").activated, replay(pg).members.get("b").activated, replayEqualsLive })

  run forgetVoucherTest =
    initWith("capital", "active")
      .then(all { cJoin("b", true, ""), notifyUnchanged })
      .then(all { cJoin("c", true, "b"), notifyUnchanged })
      .then(all { cCommit, notifyUnchanged })
      .then(all { cForget("b"), notifyUnchanged })
      .expect(and { not(forgetKeepsOthers), forgetKeepsOtherJoins, eligibleIn(mem, "c"), mem.members.get("c").vouchedBy == "", safety })

  run droppedSurfaceReturnsOnUseTest =
    initWith("notify", "active")
      .then(all { setActive(true), capitalUnchanged })
      .then(all { notifyAdd(3, true), capitalUnchanged })
      .then(all { plan("r1", "claude"), capitalUnchanged })
      .then(all { reread("r1", "claude"), capitalUnchanged })
      .then(all { recordDelivery("r1"), capitalUnchanged })
      .then(all { enqueue("r1"), capitalUnchanged })
      .then(all { notifyAdd(4, true), capitalUnchanged })
      .then(all { plan("r1", "claude"), capitalUnchanged })
      .then(all { reread("r1", "claude"), capitalUnchanged })
      .then(all { recordDelivery("r1"), capitalUnchanged })
      .then(all { enqueue("r1"), capitalUnchanged })
      .then(all { queueSend(Set(3)), capitalUnchanged })
      .then(all { queueSend(Set(4)), capitalUnchanged })
      .then(all { sweepOne(Set(3)), capitalUnchanged })
      .then(all { sweepOne(Set(4)), capitalUnchanged })
      .then(all { setActive(false), capitalUnchanged })
      .then(all { setActive(true), capitalUnchanged })
      .expect(and { sig.streak == 2, not(claudeUsable), targets == Set("imessage"), safety })
      .then(all { readApp("ntwrk", "web"), capitalUnchanged })
      .expect(and { sig.streak == 2, not(claudeUsable), safety })
      .then(all { readApp("ntwrk", "claude"), capitalUnchanged })
      .expect(and { sig.streak == 0, claudeUsable, targets.contains("claude"), droppedSurfaceReturnsOnUse, safety })
}
```
