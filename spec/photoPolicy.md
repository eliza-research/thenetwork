# Photo intake and rating

The [photo flow model](models/photos_rating.md) covers storage, asynchronous rating, deletion, and the authority checks around each effect.

## Story: Let love use my photos for private matching

> As an adult slop.date member, I want the service to keep my own photos private and use a bounded set for matching.

### Only a shared or Love line can accept photos for Love

A text attachment on another app's dedicated line cannot trigger a Love consent request, attachment fetch, or upload. A shared line or a Love line still checks the sender's age, membership, and consent before it fetches the attachment.

```quint
pure def textPhotoLineAllowed(sharedLine: bool, loveLine: bool): bool =
  sharedLine or loveLine

pure def lawDedicatedOtherLineCannotTakeLovePhoto(sharedLine: bool, loveLine: bool): bool =
  (not(sharedLine) and not(loveLine)) implies not(textPhotoLineAllowed(sharedLine, loveLine))
```

### The rater requires an adult age without a failed age check

The shared age policy supplies the adult eligibility result. A known failed age check excludes the subject. The production platform also requires a live membership, consent where applicable, and no ban.

```quint
pure def photoSubjectAllowed(adult: bool, ageCheckFailed: bool): bool =
  adult and not(ageCheckFailed)

pure def lawRatingRequiresAdult(ageCheckFailed: bool): bool =
  not(photoSubjectAllowed(false, ageCheckFailed))
```

### Photo intake and rating have separate limits

Love accepts up to six stored photos per person, at most eight MiB per upload. A rating uses up to four photos at most four MiB each. The text attachment handler also reads at most four photos in one message.

```quint
pure val uploadMaxBytes: int = 8388608
pure val uploadMaxPerPerson: int = 6
pure val ratingMaxPhotos: int = 4
pure val ratingMaxBytes: int = 4194304
pure val photoMaxPerMessage: int = 4

pure def photoSlotsFull(storedCount: int): bool =
  storedCount >= uploadMaxPerPerson
```
