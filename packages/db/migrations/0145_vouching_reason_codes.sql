-- 0145: vouching reason columns hold bounded reason codes only (0144's zero-plaintext-PII
-- invariant). The staff revoke-abuse endpoint and the ban path forwarded free-text staff
-- notes into member_vouch_standing.vouching_revoked_reason, member_vouches.revoked_reason,
-- and member_vouch_ledger.reason. Scrub any stored non-code value to the fallback code for
-- its row, then enforce the code shape with CHECK constraints so no writer can reintroduce
-- free text. Code-shaped values (confirmed_harassment, voucher_abuse:confirmed_abuse,
-- clean_attendance:friendship, issued) are preserved unchanged. This shape is
-- deliberately broader than VouchingStore.reasonCode(): internal writers store
-- fixed single-word codes (issued, expired), while caller-supplied reasons must
-- contain an underscore in the first segment so a bare name cannot pass.
-- Run as the schema owner with BYPASSRLS, like 0134: the tables use FORCE ROW LEVEL SECURITY.
set local row_security = off;

update platform.member_vouch_standing
set vouching_revoked_reason = 'confirmed_abuse'
where vouching_revoked_reason is not null
  and vouching_revoked_reason !~ '^[a-z][a-z0-9]*(_[a-z0-9]+)*(:[a-z][a-z0-9]*(_[a-z0-9]+)*)?$';

update platform.member_vouches
set revoked_reason = case when status = 'expired' then 'expired' else 'confirmed_abuse' end
where revoked_reason is not null
  and revoked_reason !~ '^[a-z][a-z0-9]*(_[a-z0-9]+)*(:[a-z][a-z0-9]*(_[a-z0-9]+)*)?$';

update platform.member_vouch_ledger
set reason = case event_kind
  when 'seed_grant' then 'seed_voucher_granted'
  when 'clean_meetup_earned' then 'clean_meetup_completed'
  when 'vouch_issued' then 'issued'
  when 'vouching_suspended' then 'abuse_threshold_exceeded'
  else 'confirmed_abuse'
end
where reason is not null
  and reason !~ '^[a-z][a-z0-9]*(_[a-z0-9]+)*(:[a-z][a-z0-9]*(_[a-z0-9]+)*)?$';

alter table platform.member_vouch_standing
  add constraint member_vouch_standing_reason_code
  check (vouching_revoked_reason is null
    or vouching_revoked_reason ~ '^[a-z][a-z0-9]*(_[a-z0-9]+)*(:[a-z][a-z0-9]*(_[a-z0-9]+)*)?$');

alter table platform.member_vouches
  add constraint member_vouches_reason_code
  check (revoked_reason is null
    or revoked_reason ~ '^[a-z][a-z0-9]*(_[a-z0-9]+)*(:[a-z][a-z0-9]*(_[a-z0-9]+)*)?$');

alter table platform.member_vouch_ledger
  add constraint member_vouch_ledger_reason_code
  check (reason is null
    or reason ~ '^[a-z][a-z0-9]*(_[a-z0-9]+)*(:[a-z][a-z0-9]*(_[a-z0-9]+)*)?$');
