create table if not exists public.reading_progress (
    user_id uuid not null references auth.users(id) on delete cascade,
    work_id text not null,
    work_type text not null,
    chapter_index integer not null default 0 check (chapter_index >= 0),
    chapter_label text not null default '',
    page_number integer not null default 1 check (page_number >= 1),
    total_pages integer check (total_pages is null or total_pages >= 1),
    last_read_at timestamptz not null default now(),
    constraint reading_progress_user_work_unique unique (user_id, work_id)
);

create index if not exists reading_progress_user_recent_idx
    on public.reading_progress (user_id, last_read_at desc);

alter table public.reading_progress enable row level security;

drop policy if exists "Users can view their own reading progress" on public.reading_progress;
create policy "Users can view their own reading progress"
    on public.reading_progress for select
    using (auth.uid() = user_id);

drop policy if exists "Users can insert their own reading progress" on public.reading_progress;
create policy "Users can insert their own reading progress"
    on public.reading_progress for insert
    with check (auth.uid() = user_id);

drop policy if exists "Users can update their own reading progress" on public.reading_progress;
create policy "Users can update their own reading progress"
    on public.reading_progress for update
    using (auth.uid() = user_id)
    with check (auth.uid() = user_id);

drop policy if exists "Users can delete their own reading progress" on public.reading_progress;
create policy "Users can delete their own reading progress"
    on public.reading_progress for delete
    using (auth.uid() = user_id);

grant select, insert, update, delete on public.reading_progress to authenticated;

create or replace function public.keep_latest_reading_progress()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
    if tg_op = 'UPDATE' and old.last_read_at > new.last_read_at then
        return old;
    end if;
    return new;
end;
$$;

revoke all on function public.keep_latest_reading_progress() from public;

drop trigger if exists reading_progress_keep_latest on public.reading_progress;
create trigger reading_progress_keep_latest
    before update on public.reading_progress
    for each row
    execute function public.keep_latest_reading_progress();

notify pgrst, 'reload schema';
