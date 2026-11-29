-- Lost reason on deals.
--
-- Run this once in the Supabase SQL editor (project gppskzsoxprwqymfcjtu)
-- before merging the app change that writes deals.lost_reason. Nothing in
-- this repo applies it. If the column is missing, saving a project fails.
--
-- The app writes a value only while the stage is Closed Lost, and writes
-- null when the stage changes away. Allowed values are submitted_lost,
-- passed, or null.

alter table public.deals add column if not exists lost_reason text;
alter table public.deals add constraint deals_lost_reason_check check (lost_reason is null or lost_reason in ('submitted_lost','passed'));
