# Corporate Real-World Growth Missions, Proof-Status & FTC Part 465 Payout Engine Specification

## 1. Outcome-Only Settlement Rule
Photo-only placement bounties are strictly prohibited. Payouts unlock solely upon:
- (a) Verified D14-active 18+ adult joins with IRL event attendance (`T2` from #1683).
- (b) Cleared Stripe cash from an onboarded sponsor or B2B employer (`T3` + DTMF business callback verification).

## 2. FTC Part 465 & Part 255 Safeguards
- Rejects any mission prompt or payout rule conditioned on positive sentiment or rating.
- Rejects AI-persona (`chadwick` / `sloane`) consumer testimonial scripts.
- Mandates `#Ad` and first-5s spoken disclosure verification flags.

## 3. Jurisdiction & Tax Compliance Gates
- `inv_adult_only_paid`: 18+ adult verification strictly required.
- `$20` lifetime consumer referral cap.
- W-9 collection triggered > `$500/yr`.
- NYLL § 191-d `<= 15-day` payout SLA tracking.
- CA AB5 W-2 agency routing for CA cities.
- USD fiat via Stripe Connect (`lawConsumerTaskNeverUsesSlopCash`).
