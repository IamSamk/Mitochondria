const express = require('express');
const { requireAuth } = require('../../middleware/auth.middleware');
const { requireRole, requirePermission } = require('../../middleware/role.middleware');
const { asyncHandler } = require('../../middleware/async.middleware');
const { setFlash } = require('../../middleware/flash.middleware');
const { ForbiddenError } = require('../../config/errors');
const { can } = require('../../config/permissions');
const academics = require('../academics/academics.service');
const qpw = require('./qp-workflow.service');

const router = express.Router();
router.use(requireAuth, requireRole('FACULTY', 'REVIEWER', 'DEPARTMENT_HEAD', 'CONTROLLER', 'DEAN', 'ADMIN'));

const isHod = (user) => user.role === 'DEPARTMENT_HEAD';
const view = { labels: qpw.STATUS_LABELS, tones: qpw.STATUS_TONES, statuses: qpw.STATUSES };

function filtersOf(req) {
  return {
    status: req.query.status || '',
    academicYear: req.query.academicYear || '',
    semester: req.query.semester || '',
    q: (req.query.q || '').trim().slice(0, 100),
    departmentId: req.query.departmentId || ''
  };
}

/** HODs are always scoped to their own department; everyone else may filter. */
function scopedDepartment(user, requested) {
  if (isHod(user)) return user.departmentId;
  return /^\d+$/.test(String(requested || '')) ? Number(requested) : null;
}

/** Run a workflow action; validation problems become a flash message on the paper page. */
function action(fn, successMessage) {
  return asyncHandler(async (req, res) => {
    try {
      await fn(req);
      setFlash(req, 'success', typeof successMessage === 'function' ? successMessage(req) : successMessage);
    } catch (e) {
      if (e.status !== 422) throw e;
      setFlash(req, 'danger', e.message);
    }
    res.redirect(`/qp/${req.params.id}`);
  });
}

// --- Lists ---------------------------------------------------------------------------

router.get('/', asyncHandler(async (req, res) => {
  const user = req.session.user;
  const filters = filtersOf(req);
  const sections = [];
  if (user.role === 'FACULTY' || user.role === 'REVIEWER') {
    const [asSetter, asReviewer] = await Promise.all([
      user.role === 'FACULTY' ? qpw.listAllocations({ setterId: user.id }) : [],
      qpw.listAllocations({ reviewerId: user.id })
    ]);
    if (user.role === 'FACULTY') {
      sections.push({ title: 'Papers I am setting', rows: asSetter, empty: 'No question papers have been assigned to you as setter.' });
    }
    sections.push({
      title: 'Papers assigned to me for review',
      rows: asReviewer,
      empty: 'No question papers have been assigned to you for review.'
    });
  } else if (isHod(user)) {
    const [pending, all] = await Promise.all([
      qpw.listAllocations({ departmentId: user.departmentId, statuses: ['PENDING_HOD_APPROVAL', 'REVIEWER_APPROVED'] }),
      qpw.listAllocations({ ...filters, departmentId: user.departmentId })
    ]);
    sections.push({ title: 'Waiting for my approval', rows: pending, empty: 'Nothing is waiting for HOD approval.' });
    sections.push({ title: 'All department allocations', rows: all, empty: 'No papers allocated yet. Use “Allocate a paper”.', filterable: true });
  } else if (user.role === 'CONTROLLER' || user.role === 'DEAN') {
    const queueStatus = user.role === 'CONTROLLER' ? 'PENDING_COE_APPROVAL' : 'PENDING_DEAN_APPROVAL';
    const [pending, all] = await Promise.all([
      qpw.listAllocations({ status: queueStatus }),
      qpw.listAllocations({ ...filters, departmentId: scopedDepartment(user, filters.departmentId) })
    ]);
    sections.push({ title: `Waiting for ${user.role === 'CONTROLLER' ? 'COE' : 'Dean'} approval`, rows: pending, empty: 'Your approval queue is empty.' });
    sections.push({ title: 'All question papers', rows: all, empty: 'No question papers match.', filterable: true });
  } else {
    // ADMIN / SUPER_ADMIN: read-only oversight governed by sub-role permissions.
    if (!can(user, 'qp.track')) throw new ForbiddenError('Your admin sub-role does not include question paper tracking');
    const all = await qpw.listAllocations({ ...filters, departmentId: scopedDepartment(user, filters.departmentId) });
    sections.push({ title: 'All question papers', rows: all, empty: 'No question papers match.', filterable: true });
  }
  const departments = isHod(user) ? [] : await academics.listDepartments({});
  res.render('qp/index', { ...view, sections, filters, departments, title: 'Question Paper Workflow' });
}));

router.get('/allocate', requireRole('DEPARTMENT_HEAD'), asyncHandler(async (req, res) => {
  const staff = await qpw.assignableStaff(req.session.user.departmentId);
  res.render('qp/allocate', { ...staff, form: {}, errors: [], title: 'Allocate a question paper' });
}));

router.post('/allocate', requireRole('DEPARTMENT_HEAD'), asyncHandler(async (req, res) => {
  try {
    const qp = await qpw.allocate(req.session.user, req.body, req.ip);
    setFlash(req, 'success', `Allocated ${qp.qp_uid}. The setter and reviewer have been notified.`);
    return res.redirect(`/qp/${qp.id}`);
  } catch (e) {
    if (e.status !== 422) throw e;
    const staff = await qpw.assignableStaff(req.session.user.departmentId);
    return res.status(422).render('qp/allocate', { ...staff, form: req.body, errors: [e.message], title: 'Allocate a question paper' });
  }
}));

// --- Tracking & reports -------------------------------------------------------------

router.get('/tracking', requirePermission('qp.track'), asyncHandler(async (req, res) => {
  const user = req.session.user;
  const filters = filtersOf(req);
  const departmentId = scopedDepartment(user, filters.departmentId);
  const [stats, papers, departments] = await Promise.all([
    qpw.statistics({ departmentId, academicYear: filters.academicYear, semester: filters.semester }),
    qpw.listAllocations({ ...filters, departmentId }),
    isHod(user) ? [] : academics.listDepartments({})
  ]);
  res.render('qp/tracking', {
    ...view, stats, papers, filters, departments,
    canExport: can(user, 'qp.reports'),
    canRemind: ['CONTROLLER', 'DEAN', 'SUPER_ADMIN', 'DEPARTMENT_HEAD'].includes(user.role),
    title: 'Question Paper Tracking & Reports'
  });
}));

router.get('/tracking/report.csv', requirePermission('qp.reports'), asyncHandler(async (req, res) => {
  const filters = filtersOf(req);
  const csv = await qpw.reportCsv({ ...filters, departmentId: scopedDepartment(req.session.user, filters.departmentId) });
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="qp-status-report.csv"');
  res.send(csv);
}));

router.post('/tracking/remind', requireRole('CONTROLLER', 'DEAN', 'SUPER_ADMIN', 'DEPARTMENT_HEAD'), asyncHandler(async (req, res) => {
  const user = req.session.user;
  const sent = await qpw.remindPending({ departmentId: isHod(user) ? user.departmentId : null });
  setFlash(req, 'success', sent ? `Sent ${sent} pending-action reminder(s).` : 'Nothing is pending — no reminders sent.');
  res.redirect('/qp/tracking');
}));

// --- Single paper ----------------------------------------------------------------------

router.get('/:id', asyncHandler(async (req, res) => {
  const user = req.session.user;
  const qp = await qpw.getAllocation(req.params.id);
  const rel = qpw.assertCanView(user, qp);
  const showContent = qpw.canSeeContent(user, qp);
  const [actions, revisions, staff] = await Promise.all([
    qpw.listActions(qp.id),
    showContent ? qpw.listRevisions(qp.id) : [],
    rel.isHod ? qpw.assignableStaff(qp.department_id) : null
  ]);
  const allowed = qpw.availableActions(user, qp);
  res.render('qp/detail', {
    ...view, qp, rel, actions, revisions, staff, allowed, showContent,
    // Reviewers and approvers read the latest submitted snapshot, never the setter's live draft.
    latestRevision: revisions[0] || null,
    title: qp.qp_uid
  });
}));

router.post('/:id/save', action((req) => qpw.saveDraft(req.session.user, req.params.id, req.body, req.ip), 'Draft saved.'));

router.post('/:id/submit', action((req) => qpw.submit(req.session.user, req.params.id, req.body, req.ip),
  'Submitted to the reviewer. Editing is locked until the reviewer responds.'));

router.post('/:id/review', action(
  (req) => qpw.reviewerDecision(req.session.user, req.params.id, req.body.decision, req.body.comments, req.ip),
  (req) => ({
    APPROVE: 'Approved. The setter can now forward the paper to the HOD.',
    CHANGES: 'Changes requested. Editing has been restored to the setter.',
    REJECT: 'Paper rejected.'
  }[req.body.decision] || 'Saved.')));

router.post('/:id/forward', action((req) => qpw.forward(req.session.user, req.params.id, req.ip),
  'Forwarded for HOD approval.'));

for (const stage of ['hod', 'coe', 'dean']) {
  router.post(`/:id/${stage}`, action(
    (req) => qpw.stageDecision(req.session.user, stage.toUpperCase(), req.params.id, req.body.decision, req.body.comments, req.ip),
    (req) => ({ APPROVE: 'Approved and forwarded.', RETURN: 'Returned to the setter for revision.', REJECT: 'Paper rejected.' }[req.body.decision] || 'Saved.')));
}

router.post('/:id/veto', action((req) => qpw.veto(req.session.user, req.params.id, req.body.reason, req.ip), 'Paper vetoed.'));

router.post('/:id/reassign', requireRole('DEPARTMENT_HEAD'), action(
  (req) => qpw.reassign(req.session.user, req.params.id, req.body, req.ip), 'Allocation updated and the new staff notified.'));

module.exports = router;
