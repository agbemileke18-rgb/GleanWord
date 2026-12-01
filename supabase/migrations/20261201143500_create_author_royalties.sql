create table if not exists public.author_royalties (
    id uuid primary key default gen_random_uuid(),
    author_id text not null,
    corpus_id text not null,
    paystack_reference text not null unique,
    flutterwave_transfer_id text unique,
    flutterwave_reference text not null unique,
    amount numeric(12, 2) not null,
    currency text not null,
    status text not null default 'PENDING',
    failure_reason text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);
