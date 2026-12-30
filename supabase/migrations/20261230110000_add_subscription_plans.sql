create table if not exists public.subscription_plans (
    id text primary key,
    amount_ngn numeric(12, 2) not null check (amount_ngn > 0),
    paystack_plan_code text not null unique,
    active boolean not null default true
);

alter table public.subscription_plans enable row level security;

insert into public.subscription_plans (id, amount_ngn, paystack_plan_code, active)
values ('premium-monthly', 1000.00, 'PLN_ztae9rndjeto3kr', true)
on conflict (id) do update
set amount_ngn = excluded.amount_ngn,
    paystack_plan_code = excluded.paystack_plan_code,
    active = excluded.active;

notify pgrst, 'reload schema';
