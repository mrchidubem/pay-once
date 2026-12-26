create table payouts (
  id uuid primary key default gen_random_uuid(),
  -- your own name for this payout, such as "circle-7:cycle-3": asking twice for the same one makes one row
  key text not null unique,
  recipient text not null,
  -- in the smallest unit (kobo, cents). The top is the largest whole number JavaScript holds exactly.
  amount_minor bigint not null check (amount_minor between 1 and 9007199254740991),
  status text not null default 'ready' check (status in ('ready', 'paying', 'paid', 'stopped')),
  attempt int not null default 0,
  -- the bank contradicted itself about this payout: nothing more is sent until a person has looked
  hold boolean not null default false,
  claimed_at timestamptz,
  checked_at timestamptz,
  retry_at timestamptz,
  paid_at timestamptz,
  created_at timestamptz not null default now()
);
create index payouts_unfinished on payouts (status, claimed_at) where status in ('ready', 'paying');

-- Every movement is one row with a "from" and a "to", so it can't be written half way or out of balance.
create table movements (
  id bigint generated always as identity primary key,
  reference text not null unique,
  from_account text not null,
  to_account text not null check (to_account <> from_account),
  amount_minor bigint not null check (amount_minor > 0),
  created_at timestamptz not null default now()
);

-- A mistake is corrected with a new movement. The old one stays.
create function refuse_change() returns trigger language plpgsql as $$
begin
  raise exception '% is append-only', tg_table_name;
end $$;
create trigger movements_append_only before update or delete on movements
  for each row execute function refuse_change();
create trigger movements_no_truncate before truncate on movements
  for each statement execute function refuse_change();

create view balances as
  select account, sum(amount)::bigint as amount_minor
  from (
    select to_account as account, amount_minor as amount from movements
    union all
    select from_account, -amount_minor from movements
  ) sides
  group by account;

-- What a person has to look at. The same problem about the same transfer is written once.
create table alerts (
  reference text not null,
  problem text not null,
  created_at timestamptz not null default now(),
  primary key (reference, problem)
);
