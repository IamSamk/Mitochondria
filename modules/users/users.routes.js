const express = require('express');
const { body, validationResult } = require('express-validator');
const { requireAuth } = require('../../middleware/auth.middleware');
const { requireRole, requirePermission } = require('../../middleware/role.middleware');
const { asyncHandler } = require('../../middleware/async.middleware');
const { setFlash } = require('../../middleware/flash.middleware');
const users = require('./users.service');
const academics = require('../academics/academics.service');
const { ADMIN_SUB_ROLES, can } = require('../../config/permissions');

const router = express.Router();
router.use(requireAuth, requireRole('ADMIN'), requirePermission('users.manage'));

const errorsOf = (req) => validationResult(req).array().map((e) => e.msg);

const mayManageAdmins = (req) => can(req.session.user, 'admins.manage');

async function formData(req) {
  const [allRoles, departments] = await Promise.all([
    users.listRoles(),
    academics.listDepartments({ includeInactive: true })
  ]);
  const canManageAdmins = mayManageAdmins(req);
  // Admins without admins.manage never see the privileged roles in the picker.
  const roles = canManageAdmins ? allRoles : allRoles.filter((r) => !['ADMIN', 'SUPER_ADMIN'].includes(r.code));
  return { roles, departments, subRoles: ADMIN_SUB_ROLES, canManageAdmins };
}

// Admin sub-roles and their permissions; Super Admin assigns them.
router.get('/sub-roles', requirePermission('admins.manage'), asyncHandler(async (req, res) => {
  const admins = await users.listUsers({ role: 'ADMIN' });
  res.render('admin/sub-roles', { subRoles: ADMIN_SUB_ROLES, admins, title: 'Admin Sub-roles' });
}));

router.post('/:id/sub-role', requirePermission('admins.manage'), asyncHandler(async (req, res) => {
  const user = await users.getUser(req.params.id);
  try {
    await users.updateUser(user.id, {
      email: user.email, fullName: user.full_name, roleId: user.role_id, departmentId: user.department_id,
      isActive: user.is_active, adminSubRole: req.body.adminSubRole || 'GENERAL', canManageAdmins: true
    }, req.session.user.id, req.ip);
    setFlash(req, 'success', `Sub-role updated for ${user.full_name}.`);
  } catch (e) {
    if (e.status !== 422) throw e;
    setFlash(req, 'danger', e.message);
  }
  res.redirect('/admin/users/sub-roles');
}));

router.get('/', asyncHandler(async (req, res) => {
  const list = await users.listUsers({
    q: (req.query.q || '').trim(),
    role: req.query.role || '',
    active: req.query.active || ''
  });
  const roles = await users.listRoles();
  res.render('admin/users', { users: list, roles, filters: req.query, title: 'Users' });
}));

router.get('/new', asyncHandler(async (req, res) => {
  res.render('admin/user-form', {
    mode: 'create', user: null, form: {}, errors: [], ...(await formData(req)), title: 'New user'
  });
}));

router.post('/', [
  body('email').isEmail().withMessage('Enter a valid email').normalizeEmail(),
  body('fullName').trim().isLength({ min: 2, max: 120 }).withMessage('Full name must be 2-120 characters'),
  body('roleId').isInt({ min: 1 }).withMessage('Select a role'),
  body('departmentId').optional({ values: 'falsy' }).isInt({ min: 1 }).withMessage('Invalid department'),
  body('password').isLength({ min: 8, max: 200 }).withMessage('Password must be at least 8 characters')
], asyncHandler(async (req, res) => {
  if (!validationResult(req).isEmpty()) {
    return res.status(422).render('admin/user-form', {
      mode: 'create', user: null, form: req.body, errors: errorsOf(req), ...(await formData(req)), title: 'New user'
    });
  }
  try {
    await users.createUser({
      email: req.body.email,
      fullName: req.body.fullName,
      roleId: Number(req.body.roleId),
      departmentId: req.body.departmentId ? Number(req.body.departmentId) : null,
      password: req.body.password,
      adminSubRole: req.body.adminSubRole || null,
      canManageAdmins: mayManageAdmins(req)
    }, req.session.user.id, req.ip);
    setFlash(req, 'success', 'User created.');
    return res.redirect('/admin/users');
  } catch (e) {
    if (e.status === 422) {
      return res.status(422).render('admin/user-form', {
        mode: 'create', user: null, form: req.body, errors: [e.message], ...(await formData(req)), title: 'New user'
      });
    }
    throw e;
  }
}));

router.get('/:id/edit', asyncHandler(async (req, res) => {
  const user = await users.getUser(req.params.id);
  res.render('admin/user-form', {
    mode: 'edit',
    user,
    form: { ...user, fullName: user.full_name, roleId: user.role_id, departmentId: user.department_id },
    errors: [],
    ...(await formData(req)),
    title: 'Edit user'
  });
}));

router.post('/:id', [
  body('email').isEmail().withMessage('Enter a valid email').normalizeEmail(),
  body('fullName').trim().isLength({ min: 2, max: 120 }).withMessage('Full name must be 2-120 characters'),
  body('roleId').isInt({ min: 1 }).withMessage('Select a role'),
  body('departmentId').optional({ values: 'falsy' }).isInt({ min: 1 }).withMessage('Invalid department')
], asyncHandler(async (req, res) => {
  const user = await users.getUser(req.params.id);
  const render = async (errs) => res.status(422).render('admin/user-form', {
    mode: 'edit', user, form: { ...user, ...req.body }, errors: errs, ...(await formData(req)), title: 'Edit user'
  });
  if (!validationResult(req).isEmpty()) return render(errorsOf(req));
  try {
    await users.updateUser(req.params.id, {
      email: req.body.email,
      fullName: req.body.fullName,
      roleId: Number(req.body.roleId),
      departmentId: req.body.departmentId ? Number(req.body.departmentId) : null,
      isActive: req.body.isActive === 'true' || req.body.isActive === 'on',
      adminSubRole: req.body.adminSubRole === undefined ? undefined : req.body.adminSubRole,
      canManageAdmins: mayManageAdmins(req)
    }, req.session.user.id, req.ip);
    setFlash(req, 'success', 'User updated.');
    return res.redirect('/admin/users');
  } catch (e) {
    if (e.status === 422) return render([e.message]);
    throw e;
  }
}));

router.post('/:id/reset-password', [
  body('password').isLength({ min: 8, max: 200 }).withMessage('Password must be at least 8 characters')
], asyncHandler(async (req, res) => {
  if (!validationResult(req).isEmpty()) {
    setFlash(req, 'danger', validationResult(req).array()[0].msg);
    return res.redirect('/admin/users');
  }
  try {
    await users.resetPassword(req.params.id, req.body.password, req.session.user.id, req.ip,
      { canManageAdmins: mayManageAdmins(req) });
    setFlash(req, 'success', 'Password reset. Other sessions for that user were signed out.');
  } catch (e) {
    if (e.status !== 422) throw e;
    setFlash(req, 'danger', e.message);
  }
  res.redirect('/admin/users');
}));

router.post('/:id/toggle', asyncHandler(async (req, res) => {
  const user = await users.getUser(req.params.id);
  if (Number(user.id) === Number(req.session.user.id)) {
    setFlash(req, 'danger', 'You cannot deactivate your own account.');
    return res.redirect('/admin/users');
  }
  try {
    await users.updateUser(user.id, {
      email: user.email,
      fullName: user.full_name,
      roleId: user.role_id,
      departmentId: user.department_id,
      isActive: !user.is_active,
      canManageAdmins: mayManageAdmins(req)
    }, req.session.user.id, req.ip);
    setFlash(req, 'success', user.is_active ? 'User deactivated.' : 'User activated.');
  } catch (e) {
    if (e.status !== 422) throw e;
    setFlash(req, 'danger', e.message);
  }
  res.redirect('/admin/users');
}));

module.exports = router;
