# Privacy-Preserving Age-Assurance Architecture Evaluation

This document evaluates privacy-preserving age-assurance mechanisms for Issue #1684 (`packages/platform/src/age-assurance.ts` and `packages/mock-services/src/services/age-assurance.ts`).

## 1. Zero Overclaiming Disclosure

- Formal Quint and Dafny models (`spec/memberAge.md`, `spec/friendIntroAge.md`, `spec/matchLane.md`) mathematically prove that **given verified birth dates**, no person aged 19 or older is introduced to, grouped with, shown to, or relayed to a minor, and no minor enters dating, work, or commercial flows.
- Browser phone enrollment alone verifies phone possession, not legal age.
- Under Owner Decision D1, teen introductions remain enabled in code defaults until explicit written founder sign-off activates the Phase 1A adult-only switch (`enforcePhase1AGate = true` in `evaluateTeenLanePublicEnabled`). When activated, public teen matching (`teenLanePublicEnabled`) remains closed until all three prerequisites are live:
  1. Privacy-preserving age assurance active
  2. Abuse and Molestation insurance bound
  3. Named Trust and Safety Officer sign-off
- The one-staff `teenStop` kill switch always remains operational and immediately makes minors single-player.

## 2. Candidate Mechanisms (Zero Raw Biometric or ID Retention)

| Mechanism | Retention Profile | Privacy & Statutory Fit (BIPA / CUBI / NYCDPA / COPPA) | Strengths | Limitations |
|---|---|---|---|---|
| **Yoti / k-ID Zero-Storage Attestation Tokens** | Vendor deletes scan immediately; platform stores signed age-band token only | High — no raw ID image or biometric template enters platform storage | High assurance, audited zero-storage DPA, cross-platform SDK | Per-check vendor fee; requires commercial contract |
| **On-Device Facial Age Estimation** | Ephemeral local inference; signed age-band token only | High — no face image or vector transmitted or stored server-side | Fast UX, no government ID required for 13–17 | Borderline age band (17 vs 19) needs buffer or fallback check |
| **Carrier / Telco Silent Age Check** | Carrier returns age-threshold assertion; zero ID upload | High — leverages existing MNO KYC without biometric processing | Frictionless on verified mobile lines | Incomplete coverage on prepaid/MVNO/family plans |
| **Verified School-Domain / Guardian Attestation** | Verified `.edu`/school SSO or signed guardian attestation token | High — minimizes data collection for minors | Strong high-school cohort signal for `friends.help` | Not universal across all schools; needs fallback |

**Recommended Layered Strategy:**
1. Primary for adults and borderline 17–19 cohort: **Yoti / k-ID zero-storage signed tokens** (`yoti_kid_zero_storage`) paired with **carrier/telco silent checks** (`carrier_telco_age`) where available.
2. Low-friction fallback: **on-device facial age estimation** (`on_device_facial_estimation`) with conservative buffer so uncertain readings default fail-closed to `HeldForStaff` or adult-only exclusion.
3. Teen friendship corroboration: optional **school-domain / guardian attestation** (`school_domain_guardian`) when Phase 1B launches.

## 3. Hard Technical Boundaries

Implemented in `packages/platform/src/age-assurance.ts` and emulated in `packages/mock-services/src/services/age-assurance.ts`:

- **Zero Raw ID / Biometric Retention (`assertZeroBiometricRetention`):** Any payload containing government ID scans, selfies, base64 images, or facial embeddings is rejected with `BIOMETRIC_OR_RAW_ID_PROHIBITED` before storage or forwarding.
- **Signed Short-Lived Tokens:** Tokens carry only `tokenId`, `provider`, `method`, `subjectHash` (SHA-256), `ageBand` (`under_13 | minor_13_17 | adult_18_plus`), `assuranceLevel`, `issuedAtMs`, `expiresAtMs`, `nonce`, and HMAC-SHA256 `signature`. Single-use nonces prevent replay; expiry uses `Clock` only.
- **Isolated Platform Age Authority:** When an exact birth date is supplied for verified teen readiness, it stays inside the isolated platform age authority (`platform.matching_ages`) and never appears in public profiles, judge packets, or Observatory exports.
- **Cross-App Age-Velocity & Conflict Quarantine (`AgeVelocityMonitor`):** Any conflicting DOB across submissions, retry after an under-13 refusal, or `slop.date` enrollment conflicting with a minor claim immediately flags `ageConflict`, sets `teenReady = false`, and escalates to `HeldForStaff`.
- **Mandatory Reporting (`18 U.S.C. § 2258A`):** Accountable named human Trust and Safety Officer owns NCMEC CyberTipline escalations and 90-day preservation holds (`apps/observatory/src/ts-runbook.ts`).
