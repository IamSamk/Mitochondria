const bcrypt = require('bcryptjs');
const { query, withTransaction } = require('../../config/database');
const { ValidationError, NotFoundError } = require('../../config/errors');
const { logAudit } = require('../audit/audit.service');
const { ADMIN_SUB_ROLES } = require('../../config/permissions');

const PRIVILEGED_ROLES = ['ADMIN', 'SUPER_ADMIN'];

/** Only accounts with admins.manage (Super Admin) may create or change Admin / Super Admin accounts. */
async function assertMayTouch(roleId, existingRoleCode, canManageAdmins, db) {
  const target = await roleCode(roleId, db);
  if (!canManageAdmins && (PRIVILEGED_ROLES.includes(target) || PRIVILEGED_ROLES.includes(existingRoleCode))) {
    throw new ValidationError('Only a Super Admin can create or modify Admin and Super Admin accounts');
  }
  return target;
}

function normalizeSubRole(targetRole, adminSubRole) {
  if (targetRole !== 'ADMIN') return null;
  if (!adminSubRole) return 'GENERAL';
  if (!ADMIN_SUB_ROLES[adminSubRole]) throw new ValidationError('Unknown admin sub-role');
  return adminSubRole;
}

async function listRoles() {
  const { rows } = await query('SELECT id, code, name, description FROM roles ORDER BY id');
  return rows;
}

async function listUsers({ q = '', role = '', active = '' } = {}) {
  const params = [];
  const where = [];
  if (q) { params.push(`%${q}%`); where.push(`(u.full_name ILIKE $${params.length} OR u.email ILIKE $${params.length})`); }
  if (role) { params.push(role); where.push(`r.code = $${params.length}`); }
  if (active === 'true' || active === 'false') { params.push(active === 'true'); where.push(`u.is_active = $${params.length}`); }
  const { rows } = await query(
    `SELECT u.id, u.email, u.full_name, u.is_active, u.last_login_at, u.created_at, u.admin_sub_role,
            r.id AS role_id, r.code AS role_code, r.name AS role_name,
            d.id AS department_id, d.code AS department_code, d.name AS department_name
       FROM users u
       JOIN roles r ON r.id = u.role_id
       LEFT JOIN departments d ON d.id = u.department_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY u.full_name
      LIMIT 500`, params);
  return rows;
}

async function getUser(id) {
  const { rows } = await query(
    `SELECT u.*, r.code AS role_code, r.name AS role_name
       FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=$1`, [id]);
  if (!rows[0]) throw new NotFoundError('User not found');
  return rows[0];
}

async function createUser({ email, fullName, roleId, departmentId, password, adminSubRole = null, canManageAdmins = false }, actorId, ip) {
  const hash = await bcrypt.hash(password, 10);
  try {
    return await withTransaction(async (db) => {
      const target = await assertMayTouch(roleId, null, canManageAdmins, db);
      const subRole = normalizeSubRole(target, canManageAdmins ? adminSubRole : null);
      const { rows } = await db.query(
        `INSERT INTO users(email, full_name, password_hash, role_id, department_id, admin_sub_role)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, email, full_name, role_id, department_id, is_active, admin_sub_role`,
        [email.toLowerCase(), fullName.trim(), hash, roleId, departmentId || null, subRole]);
      await logAudit({ actorId, action: 'USER_CREATED', entityType: 'user', entityId: rows[0].id,
        metadata: { email: rows[0].email, roleId, adminSubRole: subRole }, ip }, db);
      return rows[0];
    });
  } catch (e) {
    if (e.code === '23505') throw new ValidationError('A user with this email already exists');
    if (e.code === '23503') throw new ValidationError('Selected role or department does not exist');
    throw e;
  }
}

async function updateUser(id, { email, fullName, roleId, departmentId, isActive, adminSubRole, canManageAdmins = false }, actorId, ip) {
  if (Number(id) === Number(actorId) && !isActive) {
    throw new ValidationError('You cannot deactivate your own account');
  }
  try {
    return await withTransaction(async (db) => {
      const before = await db.query(
        `SELECT u.is_active, u.admin_sub_role, r.code FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=$1 FOR UPDATE`, [id]);
      if (!before.rows[0]) throw new NotFoundError('User not found');
      const target = await assertMayTouch(roleId, before.rows[0].code, canManageAdmins, db);

      // Never allow the platform to be left without an active administrator.
      if (PRIVILEGED_ROLES.includes(before.rows[0].code) && (!isActive || !PRIVILEGED_ROLES.includes(target))) {
        const { rows } = await db.query(
          `SELECT count(*)::int AS n FROM users u JOIN roles r ON r.id=u.role_id
            WHERE r.code IN ('ADMIN','SUPER_ADMIN') AND u.is_active AND u.id <> $1`, [id]);
        if (rows[0].n === 0) throw new ValidationError('At least one active administrator must remain');
      }
      const subRole = normalizeSubRole(target,
        canManageAdmins && adminSubRole !== undefined ? adminSubRole : before.rows[0].admin_sub_role);

      const { rows } = await db.query(
        `UPDATE users SET email=$1, full_name=$2, role_id=$3, department_id=$4, is_active=$5, admin_sub_role=$7,
                updated_at=now() WHERE id=$6 RETURNING id, email, full_name, role_id, department_id, is_active, admin_sub_role`,
        [email.toLowerCase(), fullName.trim(), roleId, departmentId || null, isActive, id, subRole]);
      await logAudit({ actorId, action: 'USER_UPDATED', entityType: 'user', entityId: id,
        metadata: { email: rows[0].email, roleId, isActive, adminSubRole: subRole }, ip }, db);
      return rows[0];
    });
  } catch (e) {
    if (e.code === '23505') throw new ValidationError('A user with this email already exists');
    throw e;
  }
}

async function roleCode(roleId, db) {
  const { rows } = await db.query('SELECT code FROM roles WHERE id=$1', [roleId]);
  if (!rows[0]) throw new ValidationError('Selected role does not exist');
  return rows[0].code;
}

async function resetPassword(id, password, actorId, ip, { canManageAdmins = false } = {}) {
  const hash = await bcrypt.hash(password, 10);
  await withTransaction(async (db) => {
    const target = await db.query(
      'SELECT r.code FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=$1', [id]);
    if (target.rows[0] && PRIVILEGED_ROLES.includes(target.rows[0].code) && !canManageAdmins && Number(id) !== Number(actorId)) {
      throw new ValidationError('Only a Super Admin can reset an administrator password');
    }
    const { rows } = await db.query(
      'UPDATE users SET password_hash=$1, updated_at=now() WHERE id=$2 RETURNING id', [hash, id]);
    if (!rows[0]) throw new NotFoundError('User not found');
    // Invalidate every other session for the affected account.
    await db.query('DELETE FROM user_sessions WHERE sess->\'user\'->>\'id\' = $1', [String(id)]);
    await logAudit({ actorId, action: 'PASSWORD_RESET', entityType: 'user', entityId: id, ip }, db);
  });
}

async function selfProfile(userId) {
  const { rows } = await query(
    `SELECT u.id, u.email, u.full_name, r.code AS role_code, d.name AS department_name,
            u.last_login_at, u.created_at
       FROM users u JOIN roles r ON r.id=u.role_id
       LEFT JOIN departments d ON d.id=u.department_id WHERE u.id=$1`, [userId]);
  if (!rows[0]) throw new NotFoundError('User not found');
  return rows[0];
}

async function updateOwnProfile(userId, { fullName }, actorId, ip) {
  return withTransaction(async (db) => {
    const { rows } = await db.query(
      `UPDATE users SET full_name=$1, updated_at=now() WHERE id=$2
       RETURNING id, email, full_name`,
      [fullName.trim(), userId]);
    if (!rows[0]) throw new NotFoundError('User not found');
    await logAudit({
      actorId: actorId || userId, action: 'PROFILE_UPDATED', entityType: 'user',
      entityId: userId, metadata: { fullName: rows[0].full_name }, ip
    }, db);
    return rows[0];
  });
}

async function changePassword(userId, { currentPassword, newPassword }, currentSid, actorId, ip) {
  const { rows } = await query('SELECT password_hash FROM users WHERE id=$1', [userId]);
  if (!rows[0]) throw new NotFoundError('User not found');
  const matches = await bcrypt.compare(currentPassword, rows[0].password_hash);
  if (!matches) throw new ValidationError('Current password is incorrect');
  if (currentPassword === newPassword) {
    throw new ValidationError('Choose a password different from your current one');
  }
  const hash = await bcrypt.hash(newPassword, 10);
  await withTransaction(async (db) => {
    await db.query('UPDATE users SET password_hash=$1, updated_at=now() WHERE id=$2', [hash, userId]);
    // Keep the session that performed the change; sign out every other device.
    await db.query(
      `DELETE FROM user_sessions WHERE sess->'user'->>'id' = $1 AND sid <> $2`,
      [String(userId), currentSid]);
    await logAudit({
      actorId: actorId || userId, action: 'PASSWORD_CHANGED', entityType: 'user', entityId: userId, ip
    }, db);
  });
}

module.exports = {
  listRoles, listUsers, getUser, createUser, updateUser, resetPassword, selfProfile,
  updateOwnProfile, changePassword
};
