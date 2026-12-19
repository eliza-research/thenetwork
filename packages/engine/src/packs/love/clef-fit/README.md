# Clef fitting inputs

Use `pnpm run clef fit --features features.jsonl --pairs labels.jsonl` with local, consented labels.
The [command](../../../../../sim/clef-fit.ts) writes `clefWeights.json` by default. The [fitter](fit.ts) parses the labels and excludes flagged photos.

## Consent and handling rules

These rules are not optional. The operator (the founder or a named delegate) owns them.

1. **Adults only.** Use only photos of adults (18+) whose recorded age was verified by ID or selfie.
   Raters must be adults. Flag a photo if anyone in it might be under 18. The fitter and the feature
   extractor drop flagged photos. The operator removes them from the folder and checks the manifest.
2. **Consented photos only.** A photo is used only if its subject signed a release that covers rating
   research. The release must cover both fitting the rating model and using a private matching signal.
   Never show the signal to anyone. Each photo needs a consent manifest row with `photo`, `subject`,
   `age`, `ageVerified: true`, and a release ID in `consent`. Skip rating, feature extraction and
   labelling for photos without a row. Never use scraped or social-media photos, or
   member photos without that release.
3. **Labels and photos stay local.** No cloud drive, email, chat or shared link. Photos reach a rater on
   an encrypted drive or a local transfer. Return photos and labels the same way. The only
   photo bytes that ever leave the operator's machine are those sent to Cloudflare Workers AI by
   `pnpm run clef features --live`, which covers manifest-listed adults only.
4. **Raters** are the founding team and paid raters who signed the rater agreement (confidentiality,
   adults only, no copies). A rater id is a pseudonym, never a name or an email.
5. **Never shared.** No rating, rank or photo is discussed outside a labelling session. Fit reports and
   audits show aggregates only. Omit photo IDs and individual scores.
6. **Retention.** Raters delete their photo copy and labels file once the operator confirms receipt. The
   operator keeps labels, features and the manifest only while P2 runs. Then they go into an encrypted
   archive with the releases, or are deleted if a subject withdraws consent. On withdrawal, delete that
   subject's photos, labels and feature rows, then refit.

## Label input format (one JSON object per line)

```json
{"a":"s012/1.jpg","b":"s044/2.jpg","winner":"a","dim":"overall","rater":"rater-07","t":"2026-10-12T15:04:05.000Z","ms":1830,"shared":true,"repeat":false,"seed":3}
{"a":"s019/1.jpg","b":"s002/3.jpg","dim":"face","rater":"rater-07","t":"...","ms":5210,"shared":false,"repeat":false,"seed":3,"skip":true}
{"flag":"s031/2.jpg","reason":"may be under 18","rater":"rater-07","t":"..."}
```

- `a` is the left photo and `b` the right one.
- Photo ids are paths inside the chosen folder, the same ids the feature extractor writes.
- Skipped lines and flag lines are not labels. The fitter drops every label that involves a flagged
  photo.
