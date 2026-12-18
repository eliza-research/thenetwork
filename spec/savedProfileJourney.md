# Read a saved profile after leaving an app

A member begins with separate memberships and saved details in love and
friendship. The [saved profile rules](savedProfileRead.md) authorize each
read. The [account privacy rules](accountPrivacy.md) handle leaving and the
[carrier consent rules](carrierConsent.md) recognize the app named in a leave. This
journey observes the stored memberships and saved fields returned through
the shared line.

## Story: See only my saved profile for the app I use

> As a member, I want to read what I saved and keep the profile in my
> other app when I leave one.

### A read returns only this member's current profile for the requested app

A named own-profile text can include fields from the named app while
the person remains a member there. A request for another person's
profile or a different app on a dedicated line carries no saved fields.
A read changes neither membership.

```quint
type ProfileApp = Love | Friendship
type ProfileReadKind = ReadOwn | ReadSomeoneElse | ReadOnOtherLine
type ProfileShown = LoveProfile | FriendshipProfile
type ProfileMemberships = { inLove: bool, inFriendship: bool }
type ProfileTurn = { state: ProfileMemberships, out: List[ProfileShown] }

pure val initial: ProfileMemberships = { inLove: true, inFriendship: true }

pure def canReadProfile(s: ProfileMemberships, app: ProfileApp, kind: ProfileReadKind): bool = true
pure def readProfile(s: ProfileMemberships, app: ProfileApp, kind: ProfileReadKind): ProfileTurn =
  val hasMembership = if (app == Love) s.inLove else s.inFriendship
  { state: s, out: if (kind == ReadOwn and hasMembership)
    List(if (app == Love) LoveProfile else FriendshipProfile) else List() }

pure def stepReadingKeepsMemberships(before: ProfileMemberships, via: str, after: ProfileMemberships): bool =
  via == "readProfile" implies after == before
```

### An app leave removes that app's profile from later reads

A leave removes the chosen membership and preserves the other app.
Later reads from the removed app disclose no saved fields. The signed
turn recognizes spoken forms such as "leave love date" and "unsubscribe
from friends dot help". It returns an opt-out for that app and leaves
the other app's permission unchanged.

```quint
pure def canLeaveProfileApp(s: ProfileMemberships, app: ProfileApp): bool = true
pure def leaveProfileApp(s: ProfileMemberships, app: ProfileApp): ProfileTurn =
  { state: if (app == Love) { ...s, inLove: false } else { ...s, inFriendship: false }, out: List() }

pure def sometimesKeepsOnlyLove(s: ProfileMemberships): bool = s.inLove and not(s.inFriendship)
pure def sometimesKeepsOnlyFriendship(s: ProfileMemberships): bool = s.inFriendship and not(s.inLove)
pure def sometimesLeavesBothApps(s: ProfileMemberships): bool = not(s.inFriendship) and not(s.inLove)
```

### A displayed profile uses the saved location and the signed-turn size limit

Use a saved neighborhood when it has text. Otherwise show the label for
a supported home city. Omit the location when neither is known. A
display longer than 1,600 UTF-16 units gets the existing length notice
so the service never truncates a saved profile.

```quint
type LocationLabel = NeighborhoodLabel | BayAreaLabel | NewYorkLabel | NoLocationLabel
pure def savedProfileLocation(hasNeighborhood: bool, homeCity: str): LocationLabel =
  if (hasNeighborhood) NeighborhoodLabel
  else if (homeCity == "sf") BayAreaLabel
  else if (homeCity == "nyc") NewYorkLabel
  else NoLocationLabel

pure val savedProfileReplyLimit: int = 1600
pure def savedProfileFitsReply(units: int): bool = units <= savedProfileReplyLimit
```
