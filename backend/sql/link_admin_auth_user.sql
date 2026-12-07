-- Guarded link of one existing administrator row to one Supabase Auth user (run once, after migration 017).
-- No UUID is stored in this file. Pass the values as psql variables:
--   dry run (rolls back):   psql "$DATABASE_URL" -v admin_id=1 -v auth_user_id=<uuid> -f backend/sql/link_admin_auth_user.sql
--   apply (commits):        psql "$DATABASE_URL" -v admin_id=1 -v auth_user_id=<uuid> -v confirm=1 -f backend/sql/link_admin_auth_user.sql
-- The UPDATE applies only when: the Auth user exists in auth.users with a confirmed email; the admin row is active,
-- role admin and not yet linked; and no other admin row already uses that UUID.
-- Expect exactly one row in the final RETURNING output. Otherwise the guard matched nothing: do not confirm.
\set ON_ERROR_STOP on
BEGIN;

-- Review: the Auth user this UUID resolves to (must show a non-null email_confirmed_at)
SELECT id, email, email_confirmed_at FROM auth.users WHERE id = :'auth_user_id'::uuid;

-- Review: the administrator row being linked
SELECT id, username, role, is_active, auth_user_id FROM admin_users WHERE id = :admin_id FOR UPDATE;

UPDATE admin_users
SET auth_user_id = :'auth_user_id'::uuid,
    updated_at = CURRENT_TIMESTAMP
WHERE id = :admin_id
  AND role = 'admin'
  AND is_active = true
  AND auth_user_id IS NULL
  AND EXISTS (
    SELECT 1 FROM auth.users u
    WHERE u.id = :'auth_user_id'::uuid AND u.email_confirmed_at IS NOT NULL
  )
  AND NOT EXISTS (SELECT 1 FROM admin_users WHERE auth_user_id = :'auth_user_id'::uuid)
RETURNING id, username, role, auth_user_id;

\if :{?confirm}
COMMIT;
\else
ROLLBACK;
\endif
