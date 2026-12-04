const express = require('express');
const { query } = require('../config/database');
const { requireAuth } = require('../middleware/auth.middleware');
const { requireRole } = require('../middleware/role.middleware');
const academics = require('./academics/academics.service');
const exams = require('./examinations/examinations.service');
const papers = require('./question-papers/question-papers.service');
const evaluations = require('./evaluations/evaluations.service');
const scripts = require('./answer-scripts/answer-scripts.service');
const approvals = require('./approvals/approvals.service');
const supervision = require('./supervision/supervision.service');
const qpw = require('./qp-workflow/qp-workflow.service');
const { can, ADMIN_SUB_ROLES } = require('../config/permissions');

const router = express.Router();

const count = async (sql, params = []) => (await query(sql, params)).rows[0].n;

function fmtDate(value, withTime = false) {
  if (!value) return '—';
  const iso = new Date(value).toISOString();
  return withTime ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}` : iso.slice(0, 10);
}

function when(value) {
  return fmtDate(value, true);
}

const qpRow = (p) => [p.qp_uid, p.title, p.department_code, qpw.STATUS_LABELS[p.status], when(p.updated_at)];
const QP_COLUMNS = ['QP ID', 'Title', 'Dept', 'Status', 'Updated'];

/** Question-paper workflow widgets, tailored to the viewer's role. */
async function qpWidgets(user) {
  if (user.role === 'FACULTY' || user.role === 'REVIEWER') {
    const [mine, toReview] = await Promise.all([
      user.role === 'FACULTY' ? qpw.listAllocations({ setterId: user.id }) : [],
      qpw.listAllocations({ reviewerId: user.id })
    ]);
    const editable = mine.filter((p) => qpw.EDITABLE.includes(p.status));
    const pendingReview = toReview.filter((p) => qpw.REVIEWABLE.includes(p.status));
    const cards = [{ label: 'QP reviews pending', value: pendingReview.length, href: '/qp', note: `${toReview.length} assigned to review` }];
    const tables = [{ title: 'Question papers waiting for my review', href: '/qp', columns: QP_COLUMNS, empty: 'Nothing waiting for your review.', rows: pendingReview.slice(0, 6).map(qpRow) }];
    if (user.role === 'FACULTY') {
      cards.unshift({ label: 'QPs to set / revise', value: editable.length, href: '/qp', note: `${mine.length} assigned to me` });
      tables.unshift({ title: 'Question papers I am setting', href: '/qp', columns: QP_COLUMNS, empty: 'No question papers assigned to you.', rows: mine.slice(0, 6).map(qpRow) });
    }
    return { cards, tables };
  }
  if (user.role === 'DEPARTMENT_HEAD') {
    const [stats, pending] = await Promise.all([
      qpw.statistics({ departmentId: user.departmentId }),
      qpw.listAllocations({ departmentId: user.departmentId, statuses: ['PENDING_HOD_APPROVAL', 'REVIEWER_APPROVED'] })
    ]);
    return {
      cards: [
        { label: 'QPs pending HOD approval', value: stats.statusCounts.PENDING_HOD_APPROVAL, href: '/qp', note: `${stats.summary.total} allocated` },
        { label: 'QPs approved', value: stats.summary.approved, href: '/qp/tracking', note: `${stats.summary.overdue} overdue` }
      ],
      tables: [{ title: 'Question papers waiting for HOD', href: '/qp', columns: QP_COLUMNS, empty: 'Nothing waiting for HOD approval.', rows: pending.slice(0, 6).map(qpRow) }]
    };
  }
  if (user.role === 'CONTROLLER' || user.role === 'DEAN') {
    const status = user.role === 'CONTROLLER' ? 'PENDING_COE_APPROVAL' : 'PENDING_DEAN_APPROVAL';
    const [stats, pending] = await Promise.all([qpw.statistics({}), qpw.listAllocations({ status })]);
    const who = user.role === 'CONTROLLER' ? 'COE' : 'Dean';
    return {
      cards: [
        { label: `QPs pending ${who} approval`, value: pending.length, href: '/qp' },
        { label: 'QPs approved / rejected', value: `${stats.summary.approved} / ${stats.summary.rejected}`, href: '/qp/tracking', note: `${stats.summary.total} total` }
      ],
      tables: [{ title: `Question papers waiting for ${who}`, href: '/qp', columns: QP_COLUMNS, empty: `Nothing waiting for ${who} approval.`, rows: pending.slice(0, 8).map(qpRow) }]
    };
  }
  return { cards: [], tables: [] };
}

function merge(view, extra) {
  return { cards: [...extra.cards, ...view.cards], tables: [...extra.tables, ...view.tables] };
}

async function deanView(user) {
  const [stats, base, builderPapers] = await Promise.all([
    qpw.statistics({}), qpWidgets(user), papers.listForStage('PENDING_DEAN')
  ]);
  base.cards.unshift({ label: 'Papers awaiting your final approval', value: builderPapers.length, href: '/dean/papers' });
  base.cards.push(
    { label: 'Pending at COE', value: stats.pendingByLevel.COE, href: '/qp/tracking' },
    { label: 'Pending at HOD', value: stats.pendingByLevel.HOD, href: '/qp/tracking' }
  );
  base.tables.push({
    title: 'Department-wise QP summary', href: '/qp/tracking', columns: ['Department', 'Assigned', 'Approved', 'Rejected', 'In approval'],
    empty: 'No question papers allocated yet.',
    rows: stats.byDepartment.map((d) => [d.department_code, d.total, d.approved, d.rejected, d.in_approval])
  });
  return base;
}

async function adminView(user) {
  const view = await adminBaseView();
  const needs = { '/admin/users': 'users.manage', '/admin/students': 'students.manage', '/admin/academics': 'academics.manage', '/admin/audit': 'audit.view' };
  view.cards = view.cards.filter((c) => !needs[c.href] || can(user, needs[c.href]));
  if (!can(user, 'audit.view')) view.tables = [];
  if (can(user, 'qp.track')) {
    const stats = await qpw.statistics({});
    const pending = Object.values(stats.pendingByLevel).reduce((a, b) => a + b, 0);
    view.cards.push(
      { label: 'Question papers', value: stats.summary.total, href: '/qp/tracking', note: `${stats.summary.approved} approved · ${stats.summary.rejected} rejected` },
      { label: 'QPs in progress', value: pending, href: '/qp/tracking', note: `COE ${stats.pendingByLevel.COE} · Dean ${stats.pendingByLevel.Dean}` }
    );
  }
  if (user.role === 'ADMIN') {
    const sub = ADMIN_SUB_ROLES[user.adminSubRole || 'GENERAL'];
    view.notice = `Admin sub-role: ${sub.label}. ${sub.description}`;
  } else {
    view.notice = 'Super Admin: complete system access, including admin accounts and sub-roles.';
  }
  return view;
}

async function adminBaseView() {
  const [users, students, departments, courses, auditToday, recent] = await Promise.all([
    count('SELECT count(*)::int AS n FROM users WHERE is_active'),
    count('SELECT count(*)::int AS n FROM students WHERE is_active'),
    count('SELECT count(*)::int AS n FROM departments WHERE is_active'),
    count('SELECT count(*)::int AS n FROM courses WHERE is_active'),
    count(`SELECT count(*)::int AS n FROM audit_logs WHERE created_at >= now() - interval '24 hours'`),
    query(`SELECT a.action, a.entity_type, a.created_at, u.full_name AS actor_name
             FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id
            ORDER BY a.created_at DESC, a.id DESC LIMIT 8`)
  ]);
  return {
    cards: [
      { label: 'Active users', value: users, href: '/admin/users' },
      { label: 'Active students', value: students, href: '/admin/students' },
      { label: 'Departments', value: departments, href: '/admin/academics' },
      { label: 'Courses', value: courses, href: '/admin/academics' },
      { label: 'Audit events (24h)', value: auditToday, href: '/admin/audit' }
    ],
    tables: [{
      title: 'Recent activity', href: '/admin/audit', columns: ['When', 'Actor', 'Action', 'Entity'],
      empty: 'No audit activity yet.',
      rows: recent.rows.map((r) => [when(r.created_at), r.actor_name || 'System', r.action, r.entity_type || '—'])
    }]
  };
}

async function controllerView(user) {
  const [openExams, awaitingRelease, pendingScripts, awaitingFinalize, finalized, recentExams, releaseRows, scriptRows] =
    await Promise.all([
      count(`SELECT count(*)::int AS n FROM examinations WHERE status <> 'CLOSED'`),
      count(`SELECT count(*)::int AS n FROM paper_versions WHERE status = 'PENDING_COE'`),
      count(`SELECT count(*)::int AS n FROM answer_scripts
              WHERE status IN ('UPLOADED','PENDING_VERIFICATION','ON_HOLD')`),
      count(`SELECT count(*)::int AS n FROM evaluations WHERE status = 'VERIFIED'`),
      count(`SELECT count(*)::int AS n FROM evaluations WHERE status = 'FINALIZED'`),
      exams.listExams({}),
      papers.listForStage('PENDING_COE'),
      query(`SELECT s.id, st.student_code, st.full_name AS student_name, s.status, s.page_count,
                    e.name AS exam_name
               FROM answer_scripts s
               JOIN students st ON st.id = s.student_id
               JOIN examinations e ON e.id = s.exam_id
              WHERE s.status IN ('UPLOADED','PENDING_VERIFICATION','ON_HOLD')
              ORDER BY s.created_at DESC LIMIT 6`)
    ]);
  const queue = await evaluations.listEvaluations({ status: 'VERIFIED' });
  return {
    cards: [
      { label: 'Open examinations', value: openExams, href: '/controller/exams' },
      { label: 'Papers awaiting COE approval', value: awaitingRelease, href: '/controller/papers' },
      { label: 'Scripts needing attention', value: pendingScripts, href: '/controller/scripts' },
      { label: 'Marks awaiting finalize', value: awaitingFinalize, href: '/controller/marks?status=VERIFIED', note: `${finalized} finalized` }
    ],
    tables: [
      {
        title: 'Recent examinations', href: '/controller/exams', columns: ['Exam', 'Course', 'Date', 'Status'],
        empty: 'No examinations yet.',
        rows: recentExams.slice(0, 6).map((e) => [e.name, e.course_code, fmtDate(e.exam_date), e.status.replaceAll('_', ' ')])
      },
      {
        title: 'Papers awaiting your approval', href: '/controller/papers', columns: ['Exam', 'Set', 'Version', 'Marks'],
        empty: 'Nothing awaiting COE approval.',
        rows: releaseRows.slice(0, 6).map((p) => [p.exam_name, p.set_code, `v${p.version_no}`, Number(p.total_marks)])
      },
      {
        title: 'Scripts waiting for verification', href: '/controller/scripts', columns: ['Student', 'Exam', 'Status', 'Pages'],
        empty: 'No scripts waiting.',
        rows: scriptRows.rows.map((s) => [s.student_code, s.exam_name, s.status.replaceAll('_', ' '), s.page_count])
      },
      {
        title: 'Verified marks awaiting finalization', href: '/controller/marks?status=VERIFIED', columns: ['Student', 'Exam', 'Marks', 'Evaluator'],
        empty: 'Nothing waiting to be finalized.',
        rows: queue.slice(0, 6).map((ev) => [ev.student_code, ev.exam_name, Number(ev.total_marks), ev.evaluator_name])
      }
    ]
  };
}

async function facultyView(user) {
  const courseIds = await academics.facultyCourseIds(user.id);
  const [questions, queue, myPapers] = await Promise.all([
    courseIds.length
      ? count(`SELECT count(*)::int AS n FROM questions WHERE NOT is_archived AND course_id = ANY($1::bigint[])`, [courseIds])
      : 0,
    evaluations.listFacultyQueue(user.id),
    papers.listPapersForFaculty(user.id)
  ]);
  const pending = queue.filter((q) => !q.evaluation_status || ['DRAFT', 'REOPENED'].includes(q.evaluation_status));
  const submitted = queue.filter((q) => ['SUBMITTED', 'VERIFIED', 'FINALIZED'].includes(q.evaluation_status));
  const drafts = myPapers.filter((p) => ['DRAFT', 'REJECTED'].includes(p.version_status));
  return {
    cards: [
      { label: 'Assigned courses', value: courseIds.length, href: '/faculty/questions' },
      { label: 'Bank questions', value: questions, href: '/faculty/questions' },
      { label: 'Scripts to evaluate', value: pending.length, href: '/faculty/evaluations', note: `${submitted.length} submitted` },
      { label: 'Paper work', value: drafts.length, href: '/faculty/papers', note: 'draft or rejected' }
    ],
    tables: [
      {
        title: 'My evaluation queue', href: '/faculty/evaluations', columns: ['Student', 'Exam', 'Status', 'Marks'],
        empty: 'No scripts allocated to you yet.',
        rows: queue.slice(0, 6).map((q) => [
          q.student_code, q.exam_name, (q.evaluation_status || 'NOT STARTED').replaceAll('_', ' '),
          q.evaluation_marks !== null && q.evaluation_marks !== undefined ? Number(q.evaluation_marks) : '—'
        ])
      },
      {
        title: 'Papers needing attention', href: '/faculty/papers', columns: ['Exam', 'Set', 'Version', 'Status'],
        empty: 'No draft or rejected papers.',
        rows: drafts.slice(0, 6).map((p) => [p.exam_name, p.set_code, `v${p.version_no}`, p.version_status.replaceAll('_', ' ')])
      }
    ]
  };
}

async function reviewerView(user) {
  const [queue, decisions, recent] = await Promise.all([
    approvals.listQueue(),
    query(`SELECT decision, count(*)::int AS n FROM paper_approvals
            WHERE reviewer_id = $1 GROUP BY decision`, [user.id]),
    approvals.recentDecisions(user.id)
  ]);
  const counts = decisions.rows.reduce((acc, row) => { acc[row.decision] = row.n; return acc; }, {});
  return {
    cards: [
      { label: 'Papers to review', value: queue.length, href: '/reviewer/papers' },
      { label: 'Approved by me', value: counts.APPROVED || 0, href: '/reviewer/papers' },
      { label: 'Rejected by me', value: counts.REJECTED || 0, href: '/reviewer/papers' }
    ],
    tables: [
      {
        title: 'Review queue', href: '/reviewer/papers', columns: ['Exam', 'Course', 'Set', 'Submitted'],
        empty: 'The review queue is empty.',
        rows: queue.slice(0, 8).map((p) => [p.exam_name, p.course_code, `${p.set_code} v${p.version_no}`, when(p.submitted_at)])
      },
      {
        title: 'My recent decisions', href: '/reviewer/papers', columns: ['When', 'Exam', 'Set', 'Decision'],
        empty: 'No decisions yet.',
        rows: recent.map((r) => [when(r.decided_at), r.exam_name, `${r.set_code} v${r.version_no}`, r.decision])
      }
    ]
  };
}

async function printingView() {
  const released = await papers.listReleased();
  const last7 = await count(`SELECT count(*)::int AS n FROM paper_releases
                              WHERE released_at >= now() - interval '7 days'`);
  return {
    cards: [
      { label: 'Released papers', value: released.length, href: '/printing/papers' },
      { label: 'Released this week', value: last7, href: '/printing/papers' }
    ],
    tables: [{
      title: 'Ready to print', href: '/printing/papers', columns: ['Exam', 'Course', 'Set', 'Marks', 'Released'],
      empty: 'No papers have been released for printing.',
      rows: released.slice(0, 8).map((p) => [
        p.exam_name, p.course_code, `${p.set_code} v${p.version_no}`, Number(p.total_marks), when(p.released_at)
      ])
    }]
  };
}

async function headView(user) {
  const departmentId = await supervision.userDepartmentId(user.id);
  const { counts, headPapers, comments } = await supervision.overview(departmentId);
  const needsDecision = headPapers.filter((p) => p.version_status === 'PENDING_HOD');
  const beyondHod = headPapers.filter((p) => ['PENDING_COE', 'PENDING_DEAN'].includes(p.version_status));
  return {
    cards: [
      { label: 'Papers awaiting HOD decision', value: counts.awaiting_head, href: '/head/papers', note: `${counts.paper_count} papers in department` },
      { label: 'Released papers', value: counts.approved_papers, href: '/head/papers', note: `${beyondHod.length} with COE or Dean` },
      { label: 'Marks entered', value: counts.mark_rows, href: '/head/marksheets', note: `${counts.exam_count} examinations` },
      { label: 'Logistics rows', value: counts.seat_rows + counts.invigilation_rows, href: '/head/logistics', note: `${counts.seat_rows} seats · ${counts.invigilation_rows} invigilators` },
      { label: 'Faculty / students', value: `${counts.faculty_count} / ${counts.student_count}`, href: '/head/papers' }
    ],
    tables: [
      {
        title: 'Papers needing your decision', href: '/head/papers', columns: ['Exam', 'Course', 'Set', 'Teacher', 'Submitted'],
        empty: user.role === 'DEPARTMENT_HEAD' ? 'Nothing is waiting for your approval.' : 'Nothing is waiting for the HOD.',
        rows: needsDecision.slice(0, 8).map((p) => [
          p.exam_name, p.course_code, `${p.set_code} v${p.version_no}`, p.teacher_name, when(p.submitted_at)
        ])
      },
      {
        title: 'Recent department comments', href: '/head/papers', columns: ['When', 'Author', 'Exam', 'Comment'],
        empty: 'No comments in this department yet.',
        rows: comments.map((c) => [
          when(c.created_at), `${c.author_name} (${c.author_role.replaceAll('_', ' ')})`,
          `${c.exam_name} — Set ${c.set_code}`, c.body.length > 100 ? `${c.body.slice(0, 100)}…` : c.body
        ])
      }
    ]
  };
}

async function verifierView() {
  const list = await evaluations.listEvaluations({});
  const counts = list.reduce((acc, row) => { acc[row.status] = (acc[row.status] || 0) + 1; return acc; }, {});
  return {
    cards: [
      { label: 'Awaiting verification', value: counts.SUBMITTED || 0, href: '/verifier/marks?status=SUBMITTED' },
      { label: 'Sent back for correction', value: counts.REOPENED || 0, href: '/verifier/marks?status=REOPENED' },
      { label: 'Verified', value: counts.VERIFIED || 0, href: '/verifier/marks?status=VERIFIED' },
      { label: 'Finalized', value: counts.FINALIZED || 0, href: '/controller/results' }
    ],
    tables: [{
      title: 'Marks awaiting verification', href: '/verifier/marks?status=SUBMITTED',
      columns: ['Student', 'Exam', 'Marks', 'Evaluator'],
      empty: 'Nothing is waiting for verification.',
      rows: list.filter((ev) => ev.status === 'SUBMITTED').slice(0, 8).map((ev) => [
        ev.student_code, ev.exam_name, Number(ev.total_marks), ev.evaluator_name
      ])
    }]
  };
}

router.get('/dashboard', requireAuth, async (req, res, next) => {
  try {
    const user = req.session.user;
    const view = await ({
      SUPER_ADMIN: () => adminView(user),
      ADMIN: () => adminView(user),
      DEAN: () => deanView(user),
      CONTROLLER: async () => merge(await controllerView(user), await qpWidgets(user)),
      FACULTY: async () => merge(await facultyView(user), await qpWidgets(user)),
      REVIEWER: async () => merge(await reviewerView(user), await qpWidgets(user)),
      PRINTING: () => printingView(),
      VERIFIER: () => verifierView(),
      SUBJECT_HEAD: () => headView(user),
      DEPARTMENT_HEAD: async () => merge(await headView(user), await qpWidgets(user))
    }[user.role] || (() => ({ cards: [], tables: [] })))();
    res.render('dashboard', { ...view, title: 'Dashboard' });
  } catch (e) { next(e); }
});

router.get('/', (req, res) => res.redirect(req.session.user ? '/dashboard' : '/login'));
router.get('/admin', requireAuth, requireRole('ADMIN'), (req, res) => res.redirect('/dashboard'));

// Section roots and role shortcuts people type by hand. Each target enforces its own RBAC,
// so these only turn a confusing 404 into the right page (or a clear 403).
const SECTION_HOMES = {
  '/faculty': '/faculty/papers',
  '/faculty/assembly': '/faculty/assembly/contributions',
  '/faculty/seating-templates': '/faculty/seating-templates/templates',
  '/controller': '/controller/exams',
  '/reviewer': '/reviewer/papers',
  '/printing': '/printing/papers',
  '/verifier': '/verifier/marks',
  '/head': '/head/papers',
  '/student': '/student/dashboard',
  '/timetable/slots': '/timetable',
  '/papers': '/dashboard',
  '/hod': '/qp',
  '/coe': '/qp',
  '/dean': '/qp',
  '/super-admin': '/dashboard',
  '/superadmin': '/dashboard'
};
for (const [from, to] of Object.entries(SECTION_HOMES)) {
  router.get(from, requireAuth, (req, res) => res.redirect(to));
}

module.exports = router;
