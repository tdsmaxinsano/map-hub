-- 107: referral program — Home health (agency) vs Med B (Strata)
--
-- A referral is either a home-health agency referral (the default — most
-- come from TherapyBoss) or a Medicare Part B outpatient referral billed
-- by Dependable through Strata. This is independent of `source` (where it
-- came in from): a Med B referral can arrive via TherapyBoss, Strata, a
-- phone call, etc., and an agency referral can arrive via Strata.
--
-- Safe to re-run.

alter table public.referrals
  add column if not exists program text not null default 'home_health';

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'referrals_program_check'
  ) then
    alter table public.referrals
      add constraint referrals_program_check check (program in ('home_health', 'medb'));
  end if;
end $$;

create index if not exists referrals_program_idx on public.referrals (program);
