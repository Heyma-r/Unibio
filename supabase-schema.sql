create table if not exists public.app_profiles (
    id uuid primary key references auth.users (id) on delete cascade,
    display_name text not null,
    role text not null default 'Staff',
    site text not null default ''
);

alter table public.app_profiles
    add column if not exists username text;

create unique index if not exists app_profiles_username_key
    on public.app_profiles (lower(username))
    where username is not null;

alter table public.app_profiles enable row level security;

drop policy if exists "Users can read their own profile" on public.app_profiles;
create policy "Users can read their own profile"
    on public.app_profiles
    for select
    to authenticated
    using (auth.uid() = id);

grant select on public.app_profiles to authenticated;

create or replace function public.resolve_login_email(p_username text)
returns text
language sql
security definer
set search_path = public, pg_temp
as $$
    select users.email
    from public.app_profiles as profile
    join auth.users as users on users.id = profile.id
    where profile.username is not null
      and lower(trim(profile.username)) = lower(trim(p_username))
    limit 1;
$$;

revoke all on function public.resolve_login_email(text) from public;
grant execute on function public.resolve_login_email(text) to anon, authenticated;

create table if not exists public.unibio_app_state (
    id text primary key check (id = 'shared'),
    data jsonb not null,
    version bigint not null default 1,
    updated_at timestamptz not null default now(),
    updated_by uuid references auth.users (id)
);

alter table public.unibio_app_state enable row level security;

drop policy if exists "Authenticated users can read shared state" on public.unibio_app_state;
create policy "Authenticated users can read shared state"
    on public.unibio_app_state
    for select
    to authenticated
    using (
        exists (
            select 1
            from public.app_profiles as profile
            where profile.id = auth.uid()
        )
    );

grant select on public.unibio_app_state to authenticated;

create or replace function public.initialize_shared_state(p_initial_data jsonb)
returns table (data jsonb, version bigint)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
    if auth.uid() is null or not exists (
        select 1 from public.app_profiles as profile where profile.id = auth.uid()
    ) then
        raise insufficient_privilege using message = 'Authorized UniBio profile required';
    end if;

    insert into public.unibio_app_state (id, data, updated_by)
    values ('shared', p_initial_data, auth.uid())
    on conflict (id) do nothing;

    return query
    select state.data, state.version
    from public.unibio_app_state as state
    where state.id = 'shared';
end;
$$;

create or replace function public.save_shared_state(p_expected_version bigint, p_data jsonb)
returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
    saved_version bigint;
begin
    if auth.uid() is null or not exists (
        select 1 from public.app_profiles as profile where profile.id = auth.uid()
    ) then
        raise insufficient_privilege using message = 'Authorized UniBio profile required';
    end if;

    update public.unibio_app_state
    set data = p_data,
        version = version + 1,
        updated_at = now(),
        updated_by = auth.uid()
    where id = 'shared'
      and version = p_expected_version
    returning version into saved_version;

    if saved_version is null then
        raise serialization_failure using message = 'Shared data changed. Reload the page before saving again.';
    end if;

    return saved_version;
end;
$$;

revoke all on function public.initialize_shared_state(jsonb) from public;
revoke all on function public.save_shared_state(bigint, jsonb) from public;
grant execute on function public.initialize_shared_state(jsonb) to authenticated;
grant execute on function public.save_shared_state(bigint, jsonb) to authenticated;
