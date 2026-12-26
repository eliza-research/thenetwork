# Inbox notifications

## Story: Receive each update once

A member needs one inbox across apps. A Network text must appear there without triggering a second message.

### Safety rules and reachability

The model checks notification projection, deduplication, the weekly cap and surface signals in `safety`. The `witness_*` checks cover reachable states and the `run` definitions replay specific sequences.

Production uses the generated [notification delivery rules](../notificationDelivery.md) for timing, caps, and surface scoring, the [notification dispatch machine](../notificationDispatch.md) for digest rechecks, recording and queued relevance, and the [inbox acknowledgement machine](../notificationAcknowledgement.md) for scoped reads, current-opportunity output, update tokens, seen writes, and action feedback. This model retains text identity and seen writes. The acknowledgement specification covers the opportunity lookup and whether an item is returned.

The model records the chosen outcome surface. It abstracts an assistant deep link and a button page with that assistant first as the same target. The VibeLang dispatch shell rechecks the recipient before recording. The Postgres store locks the selected items in ID order, checks that each still belongs to the recipient and remains pending, and records the claim and notice flags in one transaction. The machine treats that transaction's response as an effect result.

The model records each pending delivery's outcome and its effect on the surface signal in one step. The store commits both changes together. The model's token action combines redemption and display. In production, an app-scoped read marks only selected unseen items, and a surface that resolves subject IDs may acknowledge their display separately.

Adapted from the inbox model at `30d950e`. See the [model index](README.md) for scope and commands.

```quint
// quint-check: max-steps=25 max-samples=6000 verify-steps=3

// The single inbox (packages/notify). One person, two apps (ntwrk, love), two Network texts (each
// its own inbox subject, SD-303), two items from Notifier.add, two scheduler replicas, one assistant
// surface (claude), the outbound queue as an oracle that can send or refuse a row.
//
// Oracles (quint/README.md rule 7): due time, quiet hours, the surface score in resolveDelivery, and
// the outbound queue decision (consent ledger, person cap, provider).
//
// `safety` holds every invariant that the code on this branch keeps. The invariants that still fail
// are named values outside `safety`; each has a comment with the register id and the reason it is
// not fixed (skipped, not reproduced, refuted, or a residual found by this model).
//
// COMPARISON WITH BRANCH vibestack-matching (2026-11-18). The code by name: (Notifier.plan, dispatch, recordSent,
// stillNeeded in packages/notify/src/scheduler.ts; PgNotifyStore.addItem, recordDelivery;
// service.ts delivered, notifyRecipient, notifySink). In agreement: the weekly cap (default 2, the
// weeklyDigest decision keeps only requested items over the cap), MAX_IGNORED_STREAK, the dedupe key,
// the delivery id hash, recordDelivery (one transaction, locks the pending items in id order, refuses
// a known id or a notified, seen or expired item: SD-150), stillNeeded, the recipient (first member
// with an address, The Network first, proactiveAllowed true).
// CLOSED in the code on this branch (2026-11-21, checked in the code; the model keeps the fixed behavior):
//  - SD-151: Notifier.recordSent calls PgNotifyStore.addDelivered, which inserts the item, the net:<id> delivery
//    and notified_at in one transaction [noRepeatOfNetworkText]
//    (packages/network/test/notify-recorded-text.integration.test.ts).
//  - SD-150 (cap part, found by this model): PgNotifyStore.recordDelivery checks the weekly cap again
//    under a lock of the person, so two overlapping replicas cannot both record a counting digest
//    [schedulerRespectsCap] (packages/notify/test/wiring.test.ts "SD-150").
module notify {

  pure val APPS = Set("ntwrk", "love")
  // Network texts. Model a subject by its text ID. The stored subject may also carry the exact
  // opportunity ID (SD-303, SD-430).
  pure val TEXTS = Set(1, 2)
  // Items from Notifier.add (scheduler.ts). No production producer calls it yet (notify
  // README "Not yet: producers"); the API, its tests and a future producer do. Only these items can
  // be pending, so only they reach dispatch.
  pure val ADDED = Set(3, 4)
  pure val SUBJECTS = TEXTS.union(ADDED)
  pure val REPLICAS = Set("r1", "r2")
  // weeklyCap. The code default is 2 (scheduler.ts). The model uses 1 so that two counting texts
  // are already over the cap; the cap logic (scheduler.ts) is the same for any value.
  pure val CAP = 1
  // surface.ts
  pure val MAX_IGNORED_STREAK = 2

  // The dedupe key is person|app|event|subject (store.ts dedupeKey). One person: the subject is the
  // key, and each subject belongs to one app (odd: ntwrk, even: love).
  pure def subjApp(s: int): str = if (s % 2 == 1) "ntwrk" else "love"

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

  // The notify recipient: the first live member, The Network first (service.ts). It does not
  // read the item's app, and proactiveAllowed is always true (service.ts).
  def recipientApp: str =
    if (ms.get("ntwrk") == "active") "ntwrk" else if (ms.get("love") == "active") "love" else ""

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
    val p = pending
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
    val fresh = x.items.filter(s => items.get(s).exists and not(items.get(s).seen) and items.get(s).notified == "")
    all {
      x.phase == "planned",
      target.in(targets),
      rep' = if (fresh == Set()) rep.set(r, IDLE)
             else if (fresh == x.items) rep.set(r, { ...x, phase: "checked" })
             else if (recipientApp == "") rep.set(r, IDLE)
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
    val open = x.items.forall(s => items.get(s).exists and items.get(s).notified == "")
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
      ms.get(q.via) == "active",
      not(q.proactive and paused.get(q.via)),
      queue' = queue.set(k, { ...q, status: "sent",
        pausedLeak: q.proactive and k.exists(s => items.get(s).exists and not(items.get(s).requested) and paused.get(subjApp(s))) }),
      items' = items, net' = net, netDel' = netDel, netDelCounts' = netDelCounts, ntf' = ntf, rep' = rep,
      sig' = sig, ms' = ms, paused' = paused,
    }
  }

  // The queue ends the row unsent: refused (consent ledger, person cap, opted out), expired, or
  // obsolete (stale: stillNeeded is false). Notify is not told (no feedback path, SD-095).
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
    // A read with nothing new is a stutter, except a use of a dropped surface.
    SUBJECTS.exists(s => items.get(s).exists and subjApp(s) == app and not(items.get(s).seen))
      or (surface == "claude" and sig.exists and sig.streak >= MAX_IGNORED_STREAK),
    items' = SUBJECTS.mapBy(s => if (items.get(s).exists and subjApp(s) == app) { ...items.get(s), seen: true } else items.get(s)),
    sig' = if (surface == "claude" and signalsAllowed)
             if (sig.exists) { ...sig, usedWhileDropped: sig.usedWhileDropped or (sig.active and sig.streak >= MAX_IGNORED_STREAK) }
             else { ...sig, exists: true, everCreated: true }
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

  // sweep (scheduler.ts sweep): an open scheduler delivery past the outcome window is "ignored",
  // and the target surface's streak goes up (pg-store.ts expireDeliveries).
  action sweepOne(k: Set[int]): bool = all {
    ntf.keys().contains(k), ntf.get(k).outcome == "open",
    ntf' = ntf.set(k, { ...ntf.get(k), outcome: "ignored" }),
    sig' = if (ntf.get(k).target == "claude" and signalsAllowed)
             if (sig.exists) { ...sig, streak: sig.streak + 1 } else { ...sig, exists: true, everCreated: true, streak: 1 }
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
  // Invariants

  def sentRows: Set[Set[int]] = queue.keys().filter(k => queue.get(k).status == "sent")

  // packages/notify/README.md "each person gets at most one message per send" and "replicas may
  // overlap safely: a delivery id is recorded once"; scheduler.ts "never sends two";
  // apps/backend/backend.ts. An inbox item is in at most one scheduler delivery (and so in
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

  // PRD 32.9 interruption budget: the weekly cap counts messages the member got. A scheduler
  // delivery whose text ended unsent does not count.
  // NOT IN `safety`: SD-095, skipped (needs a design decision: a feedback path from the outbound
  // queue to the inbox that undoes the notified mark and the cap count and gives a retry a new
  // identity; no production code calls Notifier.add, so no production item is pending).
  val refusedNotCounted: bool =
    ntf.keys().forall(k => not(ntf.get(k).counts and queue.keys().contains(k)
      and queue.get(k).status.in(Set("refused", "expired", "dropped"))))

  // scheduler.ts: every unnotified item goes in the next message. An item whose only text was
  // refused stays pending for a later text or a surface.
  // NOT IN `safety`: SD-095, skipped (same reason as refusedNotCounted).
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
  // NOT IN `safety`: SD-152, skipped (needs a founder or product decision on which app's member
  // carries a digest of several apps and on per-item per-app consent in the Recipient contract; no
  // production item reaches dispatch since the SD-151 fix).
  val pausedAppGetsNoProactive: bool =
    sentRows.forall(k => not(queue.get(k).pausedLeak))

  // surface.ts: a surface whose links went unused twice drops out "until the member uses it
  // again". After a use, the surface is not dropped.
  // NOT IN `safety`: SD-339, not reproduced in production (disputed). Production prefs have no
  // explicit surface and no production dispatch points at an assistant since the SD-151 fix; the
  // model still reaches it through Notifier.add. A reset on touch would not bring the surface back
  // through the score path (ignored*2 keeps the score under MIN_SCORE): a fix needs a new scoring
  // rule, a product decision.
  val droppedSurfaceReturnsOnUse: bool =
    not(sig.usedWhileDropped) or sig.streak < MAX_IGNORED_STREAK

  // retention.sql: "Preserve them for another live or pending (invited) membership".
  // Signals that existed are gone only when every membership is removed. Was SD-341; holds since 428e246.
  val signalsKeptForPending: bool =
    not(sig.everCreated and not(sig.exists) and APPS.exists(a => ms.get(a) != "removed"))

  // packages/notify/README.md "every event becomes one inbox item". Each projected Network text has
  // its own inbox item. Was SD-303 (the dedupe-key part, NT-5); holds since 893944f.
  val everyNetworkTextInInbox: bool =
    TEXTS.forall(t => not(net.get(t).projected and ms.get(subjApp(t)) != "removed")
      or (items.get(t).exists and items.get(t).text == t))

  val safety: bool = and {
    oneNotifyTextPerItem,
    noRepeatOfNetworkText,
    schedulerRespectsCap,
    signalsKeptForPending,
    everyNetworkTextInInbox,
  }

  // ================================================================================================
  // Machine

  action notifyInit(loveState: str): bool = all {
    items' = SUBJECTS.mapBy(_ => NO_ITEM),
    net' = TEXTS.mapBy(_ => { sent: false, proactive: false, projected: false }),
    netDel' = TEXTS.mapBy(_ => false),
    netDelCounts' = TEXTS.mapBy(_ => false),
    ntf' = Map(),
    queue' = Map(),
    rep' = REPLICAS.mapBy(_ => IDLE),
    sig' = { exists: false, everCreated: false, active: false, streak: 0, usedWhileDropped: false },
    ms' = Map("ntwrk" -> "active", "love" -> loveState),
    paused' = APPS.mapBy(_ => false),
  }

  // The love membership starts active or invited (open join, eliza.app entry).
  action init = {
    nondet loveState = Set("active", "invited").oneOf()
    notifyInit(loveState)
  }

  // Every non-empty set of subjects: a queue key or a delivery key.
  pure val KEYS = SUBJECTS.powerset().exclude(Set(Set()))

  action step: bool = {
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

  // ================================================================================================
  // Witnesses: each is the negation of a state that must be reachable (quint/README.md rule 4).

  // A scheduler text (a digest of Notifier.add items) is planned, recorded and sent.
  val witness_digestSent: bool = sentRows == Set()
  // A Network text is projected into the inbox as already delivered.
  val witness_networkTextProjected: bool = not(TEXTS.exists(t => net.get(t).projected and netDel.get(t)))
  // A link to the assistant goes unused and the sweep records it against the surface.
  val witness_assistantLinkIgnored: bool = sig.streak < 1

  // ================================================================================================
  // Run tests: concrete traces from the code and the tests.

  // packages/network/service/service.ts and packages/test/e2e/notify.e2e.test.ts: a delivered send
  // becomes one item with delivery net:<id>, and the scheduler has nothing to send.
  run projectionRecordsTest =
    notifyInit("active")
      .then(netSend(1, true))
      .then(projRecord(1))
      .expect(and { items.get(1).notified == "net", netDel.get(1), pending == Set(), safety })

  // SD-151 (fixed, 472cecb; packages/notify/test/notify-delivery.integration.test.ts "SD-151 a
  // Network text whose record fails half way is never texted again by the scheduler"). The item and
  // its net: delivery are one transaction, so after the projection nothing is pending and no
  // replica can plan; before the projection there is no item at all.
  run projectionAtomicTest =
    notifyInit("active")
      .then(netSend(1, false))
      .expect(and { not(items.get(1).exists), pending == Set() })
      .then(projRecord(1))
      .expect(and { items.get(1).notified == "net", pending == Set(), noRepeatOfNetworkText })
      .then(plan("r1", "imessage"))
      .fail()

  // SD-150 (fixed, a66f44e; notify-delivery.integration.test.ts "SD-150 two scheduler replicas that
  // overlap never put one item in two texts"). r1 plans {3}; item 4 arrives; r2 plans {3,4}; both
  // re-reads see 3 unnotified; r1 records {3}; r2's recordDelivery finds 3 notified and records
  // nothing, so dispatch cancels it. Item 4 stays pending for the next tick.
  run replicaOverlapTest =
    notifyInit("active")
      .then(notifyAdd(3, false))
      .then(plan("r1", "imessage"))
      .then(notifyAdd(4, false))
      .then(plan("r2", "imessage"))
      .then(reread("r1", "imessage"))
      .then(reread("r2", "imessage"))
      .then(recordDelivery("r1"))
      .then(recordDelivery("r2"))
      .expect(and { rep.get("r2").phase == "idle", ntf.keys() == Set(Set(3)), pending == Set(4) })
      .then(enqueue("r1"))
      .then(queueSend(Set(3)))
      .expect(and { oneNotifyTextPerItem, schedulerRespectsCap, safety })

  // SD-150 cap part (fixed): r2's re-read runs after r1's record, so dispatch rebuilds r2's plan
  // with {4}; the record refuses it because r1's counting digest used the cap of 1. Item 4 stays pending.
  run replicaRebuildCapTest =
    notifyInit("active")
      .then(notifyAdd(3, false))
      .then(plan("r1", "imessage"))
      .then(notifyAdd(4, false))
      .then(plan("r2", "imessage"))
      .then(reread("r1", "imessage"))
      .then(recordDelivery("r1"))
      .then(reread("r2", "imessage"))
      .expect(rep.get("r2").items == Set(4))
      .then(recordDelivery("r2"))
      .expect(and { rep.get("r2").phase == "idle", ntf.keys() == Set(Set(3)), pending == Set(4) })
      .then(enqueue("r1"))
      .then(queueSend(Set(3)))
      .expect(and { oneNotifyTextPerItem, schedulerRespectsCap, safety })

  // SD-095 (skipped): the queue refuses the text (person cap, consent); the delivery still counts
  // and the item stays notified, so no later text carries it. Only through Notifier.add.
  run refusedStillCountsTest =
    notifyInit("active")
      .then(notifyAdd(3, false))
      .then(plan("r1", "imessage"))
      .then(reread("r1", "imessage"))
      .then(recordDelivery("r1"))
      .then(enqueue("r1"))
      .then(queueEnd(Set(3), "refused"))
      .expect(and { not(refusedNotCounted), not(refusedItemsStayPending), capCount == 1, pending == Set(), safety })

  // SD-152 (skipped): a love item goes out on the ntwrk member while love is paused. Only through
  // Notifier.add.
  run pausedLoveViaNtwrkTest =
    notifyInit("active")
      .then(notifyAdd(4, false))
      .then(plan("r1", "imessage"))
      .then(setPaused("love", true))
      .then(reread("r1", "imessage"))
      .then(recordDelivery("r1"))
      .then(enqueue("r1"))
      .then(queueSend(Set(4)))
      .expect(and { not(pausedAppGetsNoProactive), safety })

  // SD-303 (dedupe-key part fixed, 893944f; packages/network/test/notify-inbox.integration.test.ts
  // "SD-303 a second Network text about one opportunity becomes its own inbox item and counts
  // toward the cap"). Two proactive texts: two items, two counted net: deliveries.
  run twoTextsTwoItemsTest =
    notifyInit("active")
      .then(netSend(1, true))
      .then(projRecord(1))
      .then(netSend(2, true))
      .then(projRecord(2))
      .expect(and { items.get(1).text == 1, items.get(2).text == 2, capCount == 2, everyNetworkTextInInbox, safety })

  // SD-341 (fixed, 428e246; packages/platform/test/notify-signals-erasure.pg.test.ts "SD-341 leaving
  // one app keeps the signals of a person whose other membership is invited").
  run leaveKeepsInvitedSignalsTest =
    notifyInit("invited")
      .then(setActive(true))
      .then(leave("ntwrk"))
      .expect(and { sig.exists, signalsKeptForPending, safety })

  // SD-339 (not reproduced in production): two links to Claude go unused and the sweep drops the
  // surface. The member then uses Claude (get_updates: touch) and turns the grant off and on; the
  // streak stays at 2, so no later notification points at Claude again. Only through Notifier.add.
  run droppedSurfaceStaysTest =
    notifyInit("active")
      .then(setActive(true))
      .then(notifyAdd(3, true))
      .then(plan("r1", "claude"))
      .then(reread("r1", "claude"))
      .then(recordDelivery("r1"))
      .then(enqueue("r1"))
      .then(notifyAdd(4, true))
      .then(plan("r1", "claude"))
      .then(reread("r1", "claude"))
      .then(recordDelivery("r1"))
      .then(enqueue("r1"))
      .then(sweepOne(Set(3)))
      .then(sweepOne(Set(4)))
      .then(setActive(false))
      .then(setActive(true))
      .then(readApp("ntwrk", "claude"))
      .expect(and { sig.streak == 2, not(claudeUsable), targets == Set("imessage"), not(droppedSurfaceReturnsOnUse) })
}
```
