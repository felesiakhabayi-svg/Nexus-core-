-- Minimal local stand-ins for Supabase auth objects used by the migration.
-- This file is used only by the disposable PostgreSQL service in CI.
create schema auth;
create table auth.users (
  id uuid primary key
);
create function auth.uid()
returns uuid
language sql
stable
as $$ select null::uuid $$;
create role authenticated;
create role service_role;
