const { query } = require('../config/database');

const wantsJson = (req) => req.accepts(['html', 'json']) === 'json' && !req.accepts('html');

/**
 * Require a logged-in user who is still active in the database
 * (so deactivating a compromised account takes effect immediately).
 * Role, admin sub-role and department are refreshed on every request so that
 * permission changes made by an administrator apply without a re-login.
 */
async function requireAuth(req, res, next) {
  try {
    const u = req.session && req.session.user;
    if (u) {
      const { rows } = await query(
        `SELECT u.is_active, u.admin_sub_role, u.department_id, r.code AS role
           FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1`, [u.id]);
      if (rows[0] && rows[0].is_active) {
        const fresh = {
          role: rows[0].role,
          adminSubRole: rows[0].admin_sub_role || null,
          departmentId: rows[0].department_id ? Number(rows[0].department_id) : null
        };
        // Only touch the session when something changed, so unchanged requests don't rewrite the store.
        for (const [k, v] of Object.entries(fresh)) if (u[k] !== v) u[k] = v;
        return next();
      }
      return req.session.destroy(() => (wantsJson(req)
        ? res.status(401).json({ success: false, error: { code: 'UNAUTHENTICATED', message: 'Account inactive' } })
        : res.redirect('/login')));
    }
    if (wantsJson(req)) {
      return res.status(401).json({ success: false, error: { code: 'UNAUTHENTICATED', message: 'Login required' } });
    }
    return res.redirect('/login');
  } catch (e) { return next(e); }
}

module.exports = { requireAuth };
