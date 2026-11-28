const { ForbiddenError } = require('../config/errors');
const { can } = require('../config/permissions');

/**
 * Deny-by-default: user must hold one of the listed role codes (server-side check).
 * SUPER_ADMIN has complete system access, so it passes any guard that admits ADMIN.
 */
function requireRole(...allowed) {
  return (req, res, next) => {
    const user = req.session && req.session.user;
    if (!user) return next(new ForbiddenError('Login required'));
    if (allowed.includes(user.role)) return next();
    if (user.role === 'SUPER_ADMIN' && allowed.includes('ADMIN')) return next();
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

module.exports = { requireRole, requirePermission };
