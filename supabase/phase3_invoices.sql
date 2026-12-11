-- Invoices for the Command Center.
--
-- Run this once in the Supabase SQL editor (project gppskzsoxprwqymfcjtu).
-- Nothing in this repo applies it. The file inserts no rows and contains
-- no clients, amounts, account numbers, or tax ids.
--
-- The app already works against public.invoices. Line items, bill-to
-- details, linked jobs, payments, and write-offs are stored in extra.
-- Columns added here mirror the fields used for filtering and totals.
-- The app never deletes an invoice row. Void and extra.deleted hide it.
-- Job payments and write-offs stay on their own tables. A payment recorded
-- on an invoice can point at one of those rows so reports count it once.

create table if not exists public.invoices (
  id text primary key,
  invoice_number text,
  status text,
  terms text,
  issue_date date,
  due_date date,
  contact_id text,
  contact_name text,
  org text,
  job_id text,
  subtotal numeric(14,2) not null default 0,
  tax numeric(14,2) not null default 0,
  discount numeric(14,2) not null default 0,
  adjustment numeric(14,2) not null default 0,
  total numeric(14,2) not null default 0,
  amount_paid numeric(14,2) not null default 0,
  notes text,
  extra jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- The app uses the same text ids as jobs. An empty uuid id column cannot
-- store those ids. Casting is safe for existing uuid values.
do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'invoices'
      and column_name = 'id' and data_type = 'uuid'
  ) then
    alter table public.invoices alter column id drop default;
    alter table public.invoices alter column id type text using id::text;
  end if;
end $$;

alter table public.invoices add column if not exists invoice_number text;
alter table public.invoices add column if not exists status text;
alter table public.invoices add column if not exists terms text;
alter table public.invoices add column if not exists issue_date date;
alter table public.invoices add column if not exists due_date date;
alter table public.invoices add column if not exists contact_id text;
alter table public.invoices add column if not exists contact_name text;
alter table public.invoices add column if not exists org text;
alter table public.invoices add column if not exists job_id text;
alter table public.invoices add column if not exists subtotal numeric(14,2) not null default 0;
alter table public.invoices add column if not exists tax numeric(14,2) not null default 0;
alter table public.invoices add column if not exists discount numeric(14,2) not null default 0;
alter table public.invoices add column if not exists adjustment numeric(14,2) not null default 0;
alter table public.invoices add column if not exists total numeric(14,2) not null default 0;
alter table public.invoices add column if not exists amount_paid numeric(14,2) not null default 0;
alter table public.invoices add column if not exists notes text;
alter table public.invoices add column if not exists extra jsonb not null default '{}'::jsonb;
alter table public.invoices add column if not exists created_at timestamptz not null default now();
alter table public.invoices add column if not exists updated_at timestamptz not null default now();

-- Money columns created earlier as integers would drop cents.
do $$
declare
  col text;
begin
  foreach col in array array['subtotal','tax','discount','adjustment','total','amount','amount_paid']
  loop
    if exists (
      select 1 from information_schema.columns
      where table_schema = 'public' and table_name = 'invoices' and column_name = col
        and data_type in ('smallint','integer','bigint')
    ) then
      execute format(
        'alter table public.invoices alter column %I type numeric(14,2) using %I::numeric(14,2)',
        col, col
      );
    end if;
  end loop;
end $$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.invoices'::regclass and contype = 'p'
  ) then
    alter table public.invoices add primary key (id);
  end if;
end $$;

alter table public.invoices drop constraint if exists invoices_status_check;
alter table public.invoices add constraint invoices_status_check
  check (status is null or status in ('Draft','Sent','Partial','Paid','Overdue','Void'));

alter table public.invoices drop constraint if exists invoices_extra_object;
alter table public.invoices add constraint invoices_extra_object
  check (extra is null or jsonb_typeof(extra) = 'object');

create index if not exists invoices_number_idx on public.invoices (invoice_number);
create index if not exists invoices_status_idx on public.invoices (status);
create index if not exists invoices_issue_date_idx on public.invoices (issue_date);
create index if not exists invoices_org_idx on public.invoices (org);
create index if not exists invoices_job_idx on public.invoices (job_id);

comment on table public.invoices is
  'Client invoices. Line items, payments, write-offs, and linked jobs live in extra. Rows are voided or marked extra.deleted, not deleted.';

alter table public.invoices enable row level security;

revoke all on table public.invoices from public;
revoke all on table public.invoices from anon;
grant select, insert, update on table public.invoices to authenticated;

-- No delete policy and no delete grant. The app voids or sets extra.deleted.

drop policy if exists invoices_select on public.invoices;
create policy invoices_select
  on public.invoices
  for select
  to authenticated
  using (public.is_team_member());

drop policy if exists invoices_insert on public.invoices;
create policy invoices_insert
  on public.invoices
  for insert
  to authenticated
  with check (public.is_team_member());

drop policy if exists invoices_update on public.invoices;
create policy invoices_update
  on public.invoices
  for update
  to authenticated
  using (public.is_team_member())
  with check (public.is_team_member());

create or replace function public.set_invoices_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists invoices_set_updated_at on public.invoices;
create trigger invoices_set_updated_at
  before update on public.invoices
  for each row
  execute function public.set_invoices_updated_at();

-- Records the change when public.audit_log exists and has the expected
-- columns. A mismatch is ignored so an invoice save still commits.
create or replace function public.log_invoice_audit()
returns trigger
language plpgsql
as $$
begin
  if to_regclass('public.audit_log') is null then
    return null;
  end if;
  begin
    insert into public.audit_log (table_name, record_id, action, old_data, new_data, created_at)
    values (
      'invoices',
      coalesce(new.id, old.id)::text,
      tg_op,
      case when tg_op = 'INSERT' then null else to_jsonb(old) end,
      case when tg_op = 'DELETE' then null else to_jsonb(new) end,
      now()
    );
  exception when others then
    null;
  end;
  return null;
end;
$$;

drop trigger if exists invoices_audit on public.invoices;
create trigger invoices_audit
  after insert or update or delete on public.invoices
  for each row
  execute function public.log_invoice_audit();

revoke all on function public.set_invoices_updated_at() from public;
revoke all on function public.set_invoices_updated_at() from anon;
revoke all on function public.log_invoice_audit() from public;
revoke all on function public.log_invoice_audit() from anon;
grant execute on function public.set_invoices_updated_at() to authenticated;
grant execute on function public.log_invoice_audit() to authenticated;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'invoices'
     ) then
    alter publication supabase_realtime add table public.invoices;
  end if;
exception when undefined_object then
  null;
end $$;
