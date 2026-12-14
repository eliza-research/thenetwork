# Requested calendar invitations

## Story: Add my booked meeting to my calendar

> As a booked participant, I want a calendar file for the meeting I asked about.

### The member asks for one current booking

In a signed conversation the member can ask for a calendar invite, optionally with the meeting's local date and 24-hour time. For a video meeting, use the member's home city. The sender must own a current adult membership in this app. [The decision on teen calendars](product/source/founder-decisions.md) excludes teen bookings. Check both conditions for a requested file, a link in a booking message, a replay and each download. A staff age pass for a friendship introduction does not authorize a calendar link. Only a future meeting with a confirmed seat and a booking notice recorded for that seat is eligible. A calendar invite is available for one matching meeting with a public venue or the confirmed video link. If several match, ask which one the member means.

```quint
type CalendarChoice = PickBooking | AskForBooking | NoBooking

pure def calendarOwnerEligible(currentAdult: bool, teenBooking: bool): bool =
  currentAdult and not(teenBooking)

pure def lawCalendarExcludesTeenBooking(currentAdult: bool): bool =
  not(calendarOwnerEligible(currentAdult, true))

pure def calendarMeetingEligible(currentAdult: bool, scheduled: bool, confirmedSeat: bool, bookingTold: bool, publicVenue: bool, remainingMs: int): bool =
  currentAdult and scheduled and confirmedSeat and bookingTold and publicVenue and remainingMs > 0

pure def calendarChoice(matches: int): CalendarChoice =
  if (matches == 1) PickBooking else if (matches > 1) AskForBooking else NoBooking

pure def lawCalendarNeedsBookingNotice(currentAdult: bool, scheduled: bool, confirmedSeat: bool, publicVenue: bool, remainingMs: int): bool =
  not(calendarMeetingEligible(currentAdult, scheduled, confirmedSeat, false, publicVenue, remainingMs))
```

### A calendar link follows the booked revision and the current owner

The signed reply and the app-scoped download grant commit together. A requested link at `/api/calendar/invite` expires after 15 minutes or at the meeting start, whichever comes first. Recheck the phone, member, opt-in, booking and exact start and revision on each download and replay. The owner is current only while the grant's phone owns the same active, opted-in adult membership.

The separate `/cal/` link in the booking message expires four hours after the meeting starts. It follows that member and booking revision. Both routes require the booking notice for that seat, including a video meeting. Creating a video room does not count as sending a notice. During an unresolved room update, withhold the calendar. After a time change, require that person’s revised notice before showing the new room. A calendar file includes the meeting time and public venue or the confirmed video link. It omits the guest list, personal contact details and private context.

```quint
pure val calendarInviteLifetimeMs = 15 * 60000
pure val calendarInvitePath = "/api/calendar/invite"

pure def calendarInviteExpiresAt(issuedAt: int, startAt: int): int =
  if (startAt < issuedAt + calendarInviteLifetimeMs) startAt else issuedAt + calendarInviteLifetimeMs

pure def calendarDownloadAllowed(currentOwner: bool, currentBooking: bool, sameStart: bool, sameRevision: bool, now: int, expiresAt: int): bool =
  currentOwner and currentBooking and sameStart and sameRevision and now < expiresAt

pure def lawCalendarLinkExpires(currentOwner: bool, currentBooking: bool, sameStart: bool, sameRevision: bool, expiresAt: int): bool =
  not(calendarDownloadAllowed(currentOwner, currentBooking, sameStart, sameRevision, expiresAt, expiresAt))

pure def lawCalendarLinkNeedsCurrentOwner(currentBooking: bool, sameStart: bool, sameRevision: bool, now: int, expiresAt: int): bool =
  not(calendarDownloadAllowed(false, currentBooking, sameStart, sameRevision, now, expiresAt))

pure def lawCalendarLinkEndsByStartAndLifetime(issuedAt: int, startAt: int): bool =
  calendarInviteExpiresAt(issuedAt, startAt) <= startAt
    and calendarInviteExpiresAt(issuedAt, startAt) <= issuedAt + calendarInviteLifetimeMs
```
