const db = require('../config/db');

/**
 * Administrator records. Authentication is Supabase Auth; a row here is the explicit administrator authorization
 * and is linked to the Supabase user through auth_user_id (migration 017). Numeric ids are unchanged.
 */
class AdminUserModel {
  /**
   * Find an active administrator by username (case-insensitive). The row carries the linked Supabase email, which is
   * used server-side only: it is never returned to the client.
   * @param {string} username
   * @returns {Promise<Object|null>}
   */
  static async findByUsername(username) {
    const queryText = `
      SELECT id, username, email, full_name, role, is_active, last_login, session_version, auth_user_id, auth_revoked_at
      FROM admin_users
      WHERE LOWER(username) = LOWER($1) AND is_active = true
      LIMIT 1;
    `;
    const result = await db.query(queryText, [username]);
    return result.rows[0] || null;
  }

  /**
   * Resolve the administrator linked to a verified Supabase user id. Returns inactive rows too so the caller can
   * report a precise reason; callers must check is_active and role.
   * @param {string} authUserId UUID from the verified token `sub` claim
   * @returns {Promise<Object|null>}
   */
  static async findByAuthUserId(authUserId) {
    const queryText = `
      SELECT id, username, email, full_name, role, is_active, last_login, created_at, updated_at,
             session_version, auth_user_id, auth_revoked_at
      FROM admin_users
      WHERE auth_user_id = $1
      LIMIT 1;
    `;
    const result = await db.query(queryText, [authUserId]);
    return result.rows[0] || null;
  }

  /**
   * Revoke every session issued before this call: Supabase access tokens with iat before auth_revoked_at are
   * rejected, and the legacy session_version bump invalidates media/stream tickets.
   */
  static async revokeSessions(id) {
    const result = await db.query(
      `UPDATE admin_users
       SET session_version = session_version + 1, auth_revoked_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1
       RETURNING session_version, auth_revoked_at;`,
      [id]
    );
    return result.rows[0] || null;
  }

  /**
   * Find admin user by ID
   * @param {number|string} id
   * @returns {Promise<Object|null>}
   */
  static async findById(id) {
    const queryText = `
      SELECT id, username, email, full_name, role, is_active, last_login, created_at, updated_at, session_version,
             auth_user_id, auth_revoked_at
      FROM admin_users
      WHERE id = $1 AND is_active = true
      LIMIT 1;
    `;
    const result = await db.query(queryText, [id]);
    return result.rows[0] || null;
  }

  /**
   * Update last login timestamp
   * @param {number|string} id
   */
  static async updateLastLogin(id) {
    const queryText = `
      UPDATE admin_users
      SET last_login = CURRENT_TIMESTAMP
      WHERE id = $1;
    `;
    await db.query(queryText, [id]);
  }
}

module.exports = AdminUserModel;
