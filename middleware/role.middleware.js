const { ForbiddenError } = require('../config/errors');
const { can } = require('../config/permissions');

const READ_METHODS = new Set(['GET', 'HEAD']);
// Secure paper / answer-script downloads count attempts and can lock a paper, so they are not "viewing".
const isDownload = (req) => /\/download(\/|$)/.test(req.path);

/**
 * True when a Super Admin may view another role's area read-only:
 * page views only (GET/HEAD), never writes and never secure downloads.
 */
function superAdminCanView(req) {
  return READ_METHODS.has(req.method) && !isDownload(req);
}

/**
 * Deny-by-default: user must hold one of the listed role codes (server-side check).
 * SUPER_ADMIN has complete system access, so it passes any guard that admits ADMIN.
 * Every other area (faculty, COE, HOD, student, ...) is open to SUPER_ADMIN read-only:
 * it can open the pages, but actions there belong to the real role holder.
 */
function requireRole(...allowed) {
  return (req, res, next) => {
    const user = req.session && req.session.user;
    if (!user) return next(new ForbiddenError('Login required'));
    if (allowed.includes(user.role)) return next();
    if (user.role === 'SUPER_ADMIN') {
      if (allowed.includes('ADMIN')) return next();
      if (superAdminCanView(req)) {
        res.locals.superAdminReadOnly = true;
        return next();
      }
      return next(new ForbiddenError('Super Admin has read-only access here. Actions in this area must be taken by the assigned role holder.'));
    }
    return next(new ForbiddenError());
  };
}

/** Require a named permission (see config/permissions.js). Admin sub-roles narrow this. */
function requirePermission(...perms) {
  return (req, res, next) => {
    const user = req.session && req.session.user;
    if (!user) return next(new ForbiddenError('Login required'));
    if (perms.some((p) => can(user, p))) return next();
    return next(new ForbiddenError('Your role or admin sub-role does not include this permission'));
  };
}

module.exports = { requireRole, requirePermission, superAdminCanView };
