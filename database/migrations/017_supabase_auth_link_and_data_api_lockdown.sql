-- 017: Supabase Auth administrator link and Data API lockdown (additive; no existing row is changed).
--
-- 1. admin_users.auth_user_id links an existing numeric administrator (id is preserved) to one Supabase Auth user.
--    NULL = not linked. The link is written only by backend/sql/link_admin_auth_user.sql, never by this migration.
-- 2. admin_users.auth_revoked_at is set on logout / password change; Supabase tokens issued before it are rejected.
-- 3. Browser-reachable roles (PUBLIC, anon, authenticated) get no direct access to application tables, sequences or
--    functions. The backend's own role keeps its privileges: the grants below are re-issued to the migration role,
--    which is the same role the backend connects with (migrator runs under DATABASE_URL).
--
-- Runs inside the migrator's BEGIN/COMMIT. Do not add transaction control or CONCURRENTLY statements here.

ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS auth_user_id UUID;
ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS auth_revoked_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'admin_users_auth_user_id_key' AND conrelid = 'admin_users'::regclass
  ) THEN
    ALTER TABLE admin_users ADD CONSTRAINT admin_users_auth_user_id_key UNIQUE (auth_user_id);
  END IF;
END $$;

-- 0. Abort before changing anything unless the migration role can still reach every public table: it must be a
--    superuser, have BYPASSRLS, or own the table. Otherwise enabling RLS would silently cut off the backend.
DO $$
DECLARE
  r RECORD;
  v_privileged BOOLEAN;
BEGIN
  SELECT rolsuper OR rolbypassrls INTO v_privileged FROM pg_roles WHERE rolname = current_user;
  IF NOT COALESCE(v_privileged, false) THEN
    FOR r IN
      SELECT c.relname, pg_get_userbyid(c.relowner) AS owner
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
    LOOP
      IF r.owner <> current_user THEN
        RAISE EXCEPTION 'migration 017 aborted: role % neither bypasses RLS nor owns public.% (owner %)',
          current_user, r.relname, r.owner;
      END IF;
    END LOOP;
  END IF;
END $$;

-- 1. Enable RLS on every application table in public. With no policies, non-owner roles see no rows.
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', r.tablename);
  END LOOP;
END $$;

-- 2. Re-issue the backend role's explicit privileges (idempotent; the owner already has them).
DO $$
BEGIN
  EXECUTE format('GRANT ALL ON ALL TABLES IN SCHEMA public TO %I', current_user);
  EXECUTE format('GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO %I', current_user);
  EXECUTE format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO %I', current_user);
END $$;

-- 3. Revoke inherited PUBLIC privileges on existing application objects.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;

-- 4. Remove Supabase Data API roles (present on Supabase only) from existing objects and from future defaults.
DO $$
DECLARE
  role_name TEXT;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I', role_name);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %I', role_name);
    END IF;
  END LOOP;
END $$;

-- 5. Default privileges for future objects created by the migration role: no PUBLIC access, both schema-scoped and
--    global (objects the role creates in any schema). Functions get no PUBLIC EXECUTE by default.
DO $$
BEGIN
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC', current_user);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC', current_user);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM PUBLIC', current_user);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC', current_user);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON TABLES FROM PUBLIC', current_user);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON SEQUENCES FROM PUBLIC', current_user);
END $$;
