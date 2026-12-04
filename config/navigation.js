// Sidebar items per role. Menu visibility is cosmetic; every route enforces RBAC server-side.
// An optional third element names the permission required to show the item (admin sub-roles).
const { can } = require('./permissions');

const QP = ['QP Assignments', '/qp'];
const QP_TRACKING = ['QP Tracking & Reports', '/qp/tracking', 'qp.track'];

const ADMIN_ITEMS = [
  ['Dashboard', '/dashboard'],
  ['Users', '/admin/users', 'users.manage'],
  ['Students', '/admin/students', 'students.manage'],
  ['Departments & Courses', '/admin/academics', 'academics.manage'],
  ['Audit Log', '/admin/audit', 'audit.view'],
  ['Question Papers', '/qp', 'qp.track'],
  QP_TRACKING
];

// Super Admin can open every other role's area read-only (see middleware/role.middleware.js).
// An item with no path renders as a section heading.
const SUPER_ADMIN_READ_ONLY = [
  ['Read-only views', null],
  ['COE: Examinations', '/controller/exams'],
  ['COE: Paper Approvals', '/controller/papers'],
  ['Dean: Paper Approvals', '/dean/papers'],
  ['COE: Answer Scripts', '/controller/scripts'],
  ['COE: Marks', '/controller/marks'],
  ['COE: Results', '/controller/results'],
  ['Revaluation', '/revaluation'],
  ['HOD: Department Papers', '/head/papers'],
  ['HOD: Marksheets', '/head/marksheets'],
  ['Faculty: Question Papers', '/faculty/papers'],
  ['Faculty: Question Bank', '/faculty/questions'],
  ['Reviewer: Papers', '/reviewer/papers'],
  ['Printing: Released Papers', '/printing/papers'],
  ['Verifier: Marks', '/verifier/marks']
];

const NAV = {
  SUPER_ADMIN: [...ADMIN_ITEMS, ['Admin Sub-roles', '/admin/users/sub-roles', 'admins.manage'], ...SUPER_ADMIN_READ_ONLY],
  ADMIN: ADMIN_ITEMS,
  CONTROLLER: [['Dashboard', '/dashboard'], ['QP Approvals (COE)', '/qp'], QP_TRACKING, ['Examinations', '/controller/exams'], ['Paper Approvals', '/controller/papers'], ['Answer Scripts', '/controller/scripts'], ['Marks', '/controller/marks'], ['Results', '/controller/results'], ['Revaluation', '/revaluation']],
  FACULTY: [['Dashboard', '/dashboard'], QP, ['Question Bank', '/faculty/questions'], ['Question Pool', '/faculty/assembly/contributions'], ['Question Papers', '/faculty/papers'], ['Marksheets', '/faculty/marksheets'], ['Seating & Invigilation', '/faculty/logistics'], ['Seating Templates', '/faculty/seating-templates/templates'], ['My Evaluations', '/faculty/evaluations']],
  REVIEWER: [['Dashboard', '/dashboard'], QP, ['Papers to Review', '/reviewer/papers']],
  PRINTING: [['Dashboard', '/dashboard'], ['Released Papers', '/printing/papers']],
  VERIFIER: [['Dashboard', '/dashboard'], ['Marks to Verify', '/verifier/marks'], ['Results', '/controller/results']],
  SUBJECT_HEAD: [['Dashboard', '/dashboard'], ['Department Papers', '/head/papers'], ['Marksheets', '/head/marksheets'], ['Seating & Invigilation', '/head/logistics']],
  DEPARTMENT_HEAD: [['Dashboard', '/dashboard'], ['QP Allocation (HOD)', '/qp'], ['Allocate a Paper', '/qp/allocate'], QP_TRACKING, ['Department Papers', '/head/papers'], ['Marksheets', '/head/marksheets'], ['Seating & Invigilation', '/head/logistics']],
  DEAN: [['Dashboard', '/dashboard'], ['QP Final Approval', '/qp'], ['Paper Approvals', '/dean/papers'], QP_TRACKING],
  STUDENT: [['Dashboard', '/dashboard'], ['My Exams', '/student/exams'], ['My Results', '/student/results'], ['My Seat', '/student/seat'], ['Revaluation', '/student/revaluation'], ['Notifications', '/student/notifications'], ['Announcements', '/announcements']]
};

/** Visible [label, path] pairs for a session user, filtered by permission. A null path is a heading. */
function navFor(user) {
  if (!user) return [];
  return (NAV[user.role] || [])
    .filter(([, , perm]) => !perm || can(user, perm))
    .map(([label, path]) => [label, path]);
}

module.exports = { NAV, navFor };
