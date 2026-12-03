// Permission model. Roles map to permission sets; ADMIN accounts additionally carry a sub-role
// that narrows what they may do. Route guards use requirePermission(); menus are filtered from the same map.

const PERMISSIONS = {
  USERS_MANAGE: 'users.manage',         // create/edit/deactivate staff accounts (non-admin)
  ADMINS_MANAGE: 'admins.manage',       // create/edit Admin & Super Admin accounts, assign admin sub-roles
  STUDENTS_MANAGE: 'students.manage',   // student registry
  ACADEMICS_MANAGE: 'academics.manage', // departments, courses, faculty-course assignments
  AUDIT_VIEW: 'audit.view',             // audit log
  QP_ALLOCATE: 'qp.allocate',           // allocate papers to setters/reviewers (HOD, own department)
  QP_TRACK: 'qp.track',                 // question paper tracking dashboard
  QP_REPORTS: 'qp.reports',             // IQAC-style statistics and CSV export
  QP_VETO: 'qp.veto'                    // veto (reject) a paper at any pre-approval stage
};

const ALL = Object.values(PERMISSIONS);

const ADMIN_SUB_ROLES = {
  GENERAL: {
    label: 'General Administrator',
    description: 'Day-to-day administration: staff accounts, students, departments/courses, audit and QP tracking.',
    permissions: ['users.manage', 'students.manage', 'academics.manage', 'audit.view', 'qp.track', 'qp.reports']
  },
  USER_MANAGER: {
    label: 'User & Student Manager',
    description: 'Manages staff accounts and the student registry only.',
    permissions: ['users.manage', 'students.manage']
  },
  ACADEMIC_MANAGER: {
    label: 'Academic Records Manager',
    description: 'Manages departments, courses and faculty-course assignments only.',
    permissions: ['academics.manage']
  },
  EXAM_OPERATIONS: {
    label: 'Examination Operations Admin',
    description: 'Monitors the question paper pipeline and holds administrative veto control.',
    permissions: ['qp.track', 'qp.reports', 'qp.veto']
  },
  AUDITOR: {
    label: 'Compliance Auditor (IQAC)',
    description: 'Read-only: audit log, QP tracking and IQAC reports.',
    permissions: ['audit.view', 'qp.track', 'qp.reports']
  }
};

const ROLE_PERMISSIONS = {
  SUPER_ADMIN: ALL,
  CONTROLLER: ['qp.track', 'qp.reports', 'qp.veto'],      // COE: examination-level approval + veto
  DEAN: ['qp.track', 'qp.reports'],                        // final approval authority
  DEPARTMENT_HEAD: ['qp.allocate', 'qp.track', 'qp.reports'] // HOD: department-scoped
};

/** Display labels used across the UI (role codes stay stable for data compatibility). */
const ROLE_LABELS = {
  SUPER_ADMIN: 'Super Admin',
  ADMIN: 'Admin',
  CONTROLLER: 'COE',
  FACULTY: 'Faculty',
  REVIEWER: 'Reviewer',
  PRINTING: 'Printing',
  VERIFIER: 'Verifier',
  SUBJECT_HEAD: 'Subject Head',
  DEPARTMENT_HEAD: 'HOD',
  DEAN: 'Dean',
  STUDENT: 'Student'
};

function permissionsFor(user) {
  if (!user) return [];
  if (user.role === 'ADMIN') {
    const sub = ADMIN_SUB_ROLES[user.adminSubRole || 'GENERAL'] || ADMIN_SUB_ROLES.GENERAL;
    return sub.permissions;
  }
  return ROLE_PERMISSIONS[user.role] || [];
}

function can(user, permission) {
  return permissionsFor(user).includes(permission);
}

/** Super Admin and Admin are both "admin-like" for routes that allow administrators. */
function isAdminRole(role) {
  return role === 'ADMIN' || role === 'SUPER_ADMIN';
}

module.exports = { PERMISSIONS, ADMIN_SUB_ROLES, ROLE_PERMISSIONS, ROLE_LABELS, permissionsFor, can, isAdminRole };
