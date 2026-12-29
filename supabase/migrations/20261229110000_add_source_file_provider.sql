alter table public.works
    add column if not exists source_file_provider text not null default 'supabase';
