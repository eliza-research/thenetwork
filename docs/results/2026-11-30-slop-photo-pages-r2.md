# Slop photo pages and private storage

LT-CORE-21 and LT-SITE-11 ran through the built Slop site, site router, Network HTTP service and disposable PostgreSQL 16 on develop `129b47b5`. The signed turns used two fictional adult members, the fixture clock and seed 1. The production R2 adapter sent requests to a loopback S3 fixture. A deterministic test rating received the image bytes, and the automatic photo screen stayed unavailable so the existing staff review path ran. No carrier or AI service ran.

| Action | Observed result |
| --- | --- |
| Open the four Slop photo pages | The built pages returned `200` with `blob:` allowed for images. |
| Upload two synthetic EXIF-tagged PNGs | The first link expired at 15 minutes. A fresh link saved both images once and rejected replay. The R2 adapter stored exactly the cleaned PNGs and the rating received the same bytes. The loopback bucket refused unsigned reads. |
| Name a photo and open the owner pages | The holdings and send-check pages returned the correct label, selection and cleaned bytes. Their JSON exposed no storage key, hash or rating. |
| Confirm a send, accept it, and release after review | The unavailable screen held the offer. Staff preview and release made exactly the selected image available. |
| Open on one browser and try another | The first open set a secure, HTTP-only, SameSite Strict cookie with a 400-day lifetime. The second browser got `403 other_device`. After two simulated days, the original browser reopened the photo and refreshed the same cookie. |
| Rotate the link, open again, and report | `PHOTO LINK` retired the old URL. The replacement opened on a new browser and refused the original browser after binding. Reporting closed access. |
| Delete the source photos | The signed command removed both private objects and their PostgreSQL photo rows. |

Run the named case against disposable loopback PostgreSQL. Set `OBSERVATORY_PG_PORT` and `OBSERVATORY_PG_DIR` to the owned cluster. The fixture uses local fake OTP and dry-run delivery. It supplies no provider credentials.

```sh
REQUIRE_PG=1 node node_modules/vitest/vitest.mjs run --configLoader runner \
  --project e2e --maxWorkers=1 tests/e2e/photo-relay.e2e.test.ts -t LT-SITE-11
```

The local run passed 92 tests across seven files, including adjacent take-back, upload expiry, photo preference and rating checks. The combined case used separate cookie jars. The Phase 1 staging walkthrough still needs two browsers, rendered photo views, deployed private R2, the real Workers AI receipt and the remaining photo preference and take-back actions.

## Public staging pages

On November 30 at 23:05 UTC, credential-free GETs of `/photos/add`, `/photos/check`, `/photos/mine` and `/photos/view` all returned `200` on ordinary Slop staging. All four responses included `blob:` in `img-src`. The same four paths returned `404` on the fresh-person Slop preview. The separate auth-mode endpoint returned `otp` on both origins. It reported backend builds `dc4c08df` and `3d7a2f7c` respectively. [Ordinary photo view](https://slop-date-staging.pages.dev/photos/view) · [Fresh-person photo view](https://fresh-person.slop-date-eliza-stage.pages.dev/photos/view)
