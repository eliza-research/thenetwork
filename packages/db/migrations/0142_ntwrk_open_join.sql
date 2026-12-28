-- 0142: open the ntwrk door (`ntwrk.party`) so platform.apps matches APPS.ntwrk.joinMode = 'open'.
-- Optional member/staff invitations remain supported; joining no longer requires one.
update platform.apps
set join_mode = 'open'
where id = 'ntwrk' and join_mode <> 'open';
