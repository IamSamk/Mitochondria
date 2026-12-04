// HOD-driven question paper allocation and approval workflow.
//
//   HOD allocates  ->  Setter edits  ->  submit  ->  Reviewer
//        Reviewer: approve | request changes (comments) | reject (comments)
//   changes requested -> editing unlocked for the setter -> resubmit -> Reviewer
//   reviewer approved -> HOD -> COE -> Dean -> APPROVED (no extra step for the setter)
//   HOD / COE / Dean may also return a paper for revision; COE and permitted admins hold veto.
//
// Every transition writes a qp_actions row (approval/rejection record) and every submission
// an immutable qp_revisions snapshot. The setter can never be the reviewer (DB CHECK + service check).
const { query, withTransaction } = require('../../config/database');
const { ValidationError, NotFoundError, ForbiddenError } = require('../../config/errors');
const { logAudit } = require('../audit/audit.service');
const notifications = require('../notifications/notifications.service');
const { can } = require('../../config/permissions');

const STATUS_LABELS = {
  ASSIGNED: 'Assigned',
  IN_PROGRESS: 'In Progress',
  SUBMITTED_FOR_REVIEW: 'Submitted for Review',
  REVISION_REQUIRED: 'Revision Required',
  RESUBMITTED: 'Resubmitted',
  REVIEWER_APPROVED: 'Reviewer Approved',
  PENDING_HOD_APPROVAL: 'Pending HOD Approval',
  PENDING_COE_APPROVAL: 'Pending COE Approval',
  PENDING_DEAN_APPROVAL: 'Pending Dean Approval',
  APPROVED: 'Approved',
  REJECTED: 'Rejected'
};
const STATUSES = Object.keys(STATUS_LABELS);
const STATUS_TONES = {
  ASSIGNED: 'secondary', IN_PROGRESS: 'info', SUBMITTED_FOR_REVIEW: 'primary', REVISION_REQUIRED: 'warning',
  RESUBMITTED: 'primary', REVIEWER_APPROVED: 'success', PENDING_HOD_APPROVAL: 'dark',
  PENDING_COE_APPROVAL: 'dark', PENDING_DEAN_APPROVAL: 'dark', APPROVED: 'success', REJECTED: 'danger'
};

const EDITABLE = ['ASSIGNED', 'IN_PROGRESS', 'REVISION_REQUIRED'];
const REVIEWABLE = ['SUBMITTED_FOR_REVIEW', 'RESUBMITTED'];
const REASSIGNABLE = ['ASSIGNED', 'IN_PROGRESS', 'SUBMITTED_FOR_REVIEW', 'REVISION_REQUIRED', 'RESUBMITTED'];
const PRE_APPROVAL = STATUSES.filter((s) => !['APPROVED', 'REJECTED'].includes(s));

/** Roles that may read paper content (others with qp.track see metadata only). */
const CONTENT_ROLES = ['CONTROLLER', 'DEAN', 'SUPER_ADMIN'];

const ACADEMIC_YEAR_RE = /^(\d{4})-(\d{2})$/;

function validAcademicYear(ay) {
  const m = ACADEMIC_YEAR_RE.exec(ay || '');
  return Boolean(m) && (Number(m[1]) + 1) % 100 === Number(m[2]);
}

function buildUid({ qpCode, academicYear, semester, id }) {
  return `QP-${academicYear}-S${semester}-${qpCode}-${String(id).padStart(4, '0')}`;
}

// --- Reads -----------------------------------------------------------------------------

const SELECT_QP = `
  SELECT q.*, d.code AS department_code, d.name AS department_name,
         c.code AS course_code, c.title AS course_title,
         s.full_name AS setter_name, s.email AS setter_email,
         r.full_name AS reviewer_name, r.email AS reviewer_email, rr.code AS reviewer_role,
         h.full_name AS allocated_by_name,
         (q.due_date IS NOT NULL AND q.due_date < current_date
            AND q.status IN ('ASSIGNED','IN_PROGRESS','REVISION_REQUIRED')) AS is_overdue
    FROM qp_allocations q
    JOIN departments d ON d.id = q.department_id
    LEFT JOIN courses c ON c.id = q.course_id
    JOIN users s ON s.id = q.setter_id
    JOIN users r ON r.id = q.reviewer_id
    JOIN roles rr ON rr.id = r.role_id
    JOIN users h ON h.id = q.allocated_by`;

async function getAllocation(id, db = { query }) {
  if (!/^\d+$/.test(String(id))) throw new NotFoundError('Question paper not found');
  const { rows } = await db.query(`${SELECT_QP} WHERE q.id = $1`, [id]);
  if (!rows[0]) throw new NotFoundError('Question paper not found');
  return rows[0];
}

/** Lists with optional filters. `scope` narrows by the viewer's relationship to the paper. */
async function listAllocations({ setterId, reviewerId, departmentId, status, statuses, academicYear, semester, q } = {}) {
  const params = [];
  const where = [];
  const add = (sql, value) => { params.push(value); where.push(sql.replace('$?', `$${params.length}`)); };
  if (setterId) add('q.setter_id = $?', setterId);
  if (reviewerId) add('q.reviewer_id = $?', reviewerId);
  if (departmentId) add('q.department_id = $?', departmentId);
  if (status && STATUSES.includes(status)) add('q.status = $?', status);
  if (statuses && statuses.length) add('q.status = ANY($?::text[])', statuses);
  if (academicYear && validAcademicYear(academicYear)) add('q.academic_year = $?', academicYear);
  if (semester && /^\d+$/.test(String(semester))) add('q.semester = $?', Number(semester));
  if (q) add(`(q.title ILIKE $? OR q.qp_code ILIKE $${params.length + 1} OR q.qp_uid ILIKE $${params.length + 1})`, `%${q}%`);
  const { rows } = await query(
    `${SELECT_QP} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY q.updated_at DESC, q.id DESC LIMIT 500`, params);
  return rows;
}

async function listActions(allocationId) {
  const { rows } = await query(
    `SELECT a.*, u.full_name AS actor_name
       FROM qp_actions a JOIN users u ON u.id = a.actor_id
      WHERE a.allocation_id = $1 ORDER BY a.created_at, a.id`, [allocationId]);
  return rows;
}

async function listRevisions(allocationId) {
  const { rows } = await query(
    `SELECT v.*, u.full_name AS submitted_by_name
       FROM qp_revisions v JOIN users u ON u.id = v.submitted_by
      WHERE v.allocation_id = $1 ORDER BY v.revision_no DESC`, [allocationId]);
  return rows;
}

/** Staff the HOD can allocate: setters from the HOD's department, reviewers from any department. */
async function assignableStaff(departmentId) {
  const [setters, reviewers, courses] = await Promise.all([
    query(`SELECT u.id, u.full_name, u.email FROM users u JOIN roles r ON r.id=u.role_id
            WHERE r.code='FACULTY' AND u.is_active AND u.department_id=$1 ORDER BY u.full_name`, [departmentId]),
    query(`SELECT u.id, u.full_name, u.email, r.code AS role, d.code AS department_code
             FROM users u JOIN roles r ON r.id=u.role_id LEFT JOIN departments d ON d.id=u.department_id
            WHERE r.code IN ('FACULTY','REVIEWER') AND u.is_active
            ORDER BY (u.department_id = $1) DESC, u.full_name`, [departmentId]),
    query(`SELECT id, code, title FROM courses WHERE department_id=$1 AND is_active ORDER BY code`, [departmentId])
  ]);
  return { setters: setters.rows, reviewers: reviewers.rows, courses: courses.rows };
}

// --- Access ----------------------------------------------------------------------------

function relationship(user, qp) {
  const uid = Number(user.id);
  return {
    isSetter: Number(qp.setter_id) === uid,
    isReviewer: Number(qp.reviewer_id) === uid,
    isHod: user.role === 'DEPARTMENT_HEAD' && Number(user.departmentId) === Number(qp.department_id),
    isCoe: user.role === 'CONTROLLER',
    isDean: user.role === 'DEAN',
    isSuperAdmin: user.role === 'SUPER_ADMIN'
  };
}

function assertCanView(user, qp) {
  const rel = relationship(user, qp);
  if (rel.isSetter || rel.isReviewer || rel.isHod || rel.isCoe || rel.isDean || rel.isSuperAdmin) return rel;
  if (user.role === 'ADMIN' && can(user, 'qp.track')) return rel;
  throw new ForbiddenError('You are not assigned to this question paper');
}

function canSeeContent(user, qp) {
  const rel = relationship(user, qp);
  return rel.isSetter || rel.isReviewer || rel.isHod || CONTENT_ROLES.includes(user.role);
}

/** Which actions the viewer may take right now (drives the detail page). */
function availableActions(user, qp) {
  const rel = relationship(user, qp);
  const status = qp.status;
  return {
    edit: rel.isSetter && EDITABLE.includes(status),
    submit: rel.isSetter && EDITABLE.includes(status),
    review: rel.isReviewer && !rel.isSetter && REVIEWABLE.includes(status),
    forward: (rel.isSetter || rel.isHod) && status === 'REVIEWER_APPROVED',
    hod: rel.isHod && status === 'PENDING_HOD_APPROVAL',
    coe: rel.isCoe && status === 'PENDING_COE_APPROVAL',
    dean: rel.isDean && status === 'PENDING_DEAN_APPROVAL',
    reassign: rel.isHod && REASSIGNABLE.includes(status),
    veto: canVeto(user, qp)
  };
}

function canVeto(user, qp) {
  if (qp.status === 'REJECTED') return false;
  // COE (examination-level) and Super Admin may veto at any stage, even after approval.
  if (user.role === 'CONTROLLER' || user.role === 'SUPER_ADMIN') return true;
  // Admins veto according to their sub-role permissions, before final approval only.
  return user.role === 'ADMIN' && can(user, 'qp.veto') && PRE_APPROVAL.includes(qp.status);
}

// --- Writes ----------------------------------------------------------------------------

async function lockAllocation(db, id) {
  if (!/^\d+$/.test(String(id))) throw new NotFoundError('Question paper not found');
  const { rows } = await db.query('SELECT * FROM qp_allocations WHERE id=$1 FOR UPDATE', [id]);
  if (!rows[0]) throw new NotFoundError('Question paper not found');
  return rows[0];
}

async function recordTransition(db, qp, { actorId, stage, action, to, comments = null, extraSql = '', ip }) {
  await db.query(
    `UPDATE qp_allocations SET status=$1, updated_at=now() ${extraSql} WHERE id=$2`, [to, qp.id]);
  await db.query(
    `INSERT INTO qp_actions(allocation_id, actor_id, stage, action, from_status, to_status, comments, revision_no)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [qp.id, actorId, stage, action, qp.status, to, comments, qp.revision_no]);
  await logAudit({
    actorId, action: `QP_${action}`, entityType: 'qp_allocation', entityId: qp.id,
    metadata: { qpUid: qp.qp_uid, from: qp.status, to, stage }, ip
  }, db);
}

async function usersWithRole(roleCode, departmentId = null) {
  const params = [roleCode];
  let sql = `SELECT u.id FROM users u JOIN roles r ON r.id=u.role_id WHERE r.code=$1 AND u.is_active`;
  if (departmentId) { params.push(departmentId); sql += ' AND u.department_id=$2'; }
  return (await query(sql, params)).rows.map((r) => Number(r.id));
}

async function send(userIds, type, title, body, qp) {
  // Notifications never block the workflow action that triggered them.
  try {
    await notifications.notify(userIds, { type, title, body, link: `/qp/${qp.id}` });
  } catch (e) {
    if (process.env.NODE_ENV !== 'test') console.error('QP notification failed', e);
  }
}

const label = (qp) => `${qp.qp_uid} — ${qp.title}`;

async function allocate(hod, input, ip) {
  if (hod.role !== 'DEPARTMENT_HEAD' || !hod.departmentId) {
    throw new ForbiddenError('Only a Head of Department can allocate question papers');
  }
  const title = String(input.title || '').trim();
  const qpCode = String(input.qpCode || '').trim().toUpperCase();
  const semester = Number(input.semester);
  const academicYear = String(input.academicYear || '').trim();
  const setterId = Number(input.setterId);
  const reviewerId = Number(input.reviewerId);
  const courseId = input.courseId ? Number(input.courseId) : null;
  const dueDate = input.dueDate || null;

  if (title.length < 3 || title.length > 200) throw new ValidationError('Title must be 3-200 characters');
  if (!/^[A-Z0-9][A-Z0-9_-]{1,29}$/.test(qpCode)) throw new ValidationError('Question paper code must be 2-30 letters, digits, - or _');
  if (!Number.isInteger(semester) || semester < 1 || semester > 12) throw new ValidationError('Semester must be between 1 and 12');
  if (!validAcademicYear(academicYear)) throw new ValidationError('Academic year must look like 2026-27');
  if (!setterId || !reviewerId) throw new ValidationError('Choose both a setter and a reviewer');
  if (setterId === reviewerId) throw new ValidationError('The setter cannot review their own paper — choose a different reviewer');
  if (dueDate && !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) throw new ValidationError('Invalid due date');

  const [setter, reviewer] = await Promise.all([
    query(`SELECT u.id, u.department_id, r.code FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=$1 AND u.is_active`, [setterId]),
    query(`SELECT u.id, r.code FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=$1 AND u.is_active`, [reviewerId])
  ]);
  if (!setter.rows[0] || setter.rows[0].code !== 'FACULTY' || Number(setter.rows[0].department_id) !== Number(hod.departmentId)) {
    throw new ValidationError('The setter must be an active faculty member of your department');
  }
  if (!reviewer.rows[0] || !['FACULTY', 'REVIEWER'].includes(reviewer.rows[0].code)) {
    throw new ValidationError('The reviewer must be an active faculty member or reviewer');
  }
  if (courseId) {
    const c = await query('SELECT department_id FROM courses WHERE id=$1', [courseId]);
    if (!c.rows[0] || Number(c.rows[0].department_id) !== Number(hod.departmentId)) {
      throw new ValidationError('The course must belong to your department');
    }
  }

  let qp;
  try {
    qp = await withTransaction(async (db) => {
      const { rows } = await db.query(
        `INSERT INTO qp_allocations(qp_uid, title, qp_code, semester, academic_year, department_id, course_id,
                                    setter_id, reviewer_id, allocated_by, due_date)
         VALUES ('PENDING-' || md5(random()::text || clock_timestamp()::text), $1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         RETURNING *`,
        [title, qpCode, semester, academicYear, hod.departmentId, courseId, setterId, reviewerId, hod.id, dueDate]);
      const created = rows[0];
      const uid = buildUid({ qpCode, academicYear, semester, id: created.id });
      await db.query('UPDATE qp_allocations SET qp_uid=$1 WHERE id=$2', [uid, created.id]);
      created.qp_uid = uid;
      await db.query(
        `INSERT INTO qp_actions(allocation_id, actor_id, stage, action, from_status, to_status, comments)
         VALUES ($1,$2,'HOD','ASSIGNED',NULL,'ASSIGNED',$3)`,
        [created.id, hod.id, input.note ? String(input.note).slice(0, 2000) : null]);
      await logAudit({ actorId: hod.id, action: 'QP_ASSIGNED', entityType: 'qp_allocation', entityId: created.id,
        metadata: { qpUid: uid, setterId, reviewerId }, ip }, db);
      return created;
    });
  } catch (e) {
    if (e.code === '23505') {
      throw new ValidationError('A question paper with this title, code, semester and academic year already exists');
    }
    throw e;
  }
  await send([setterId], 'QP_ASSIGNED', `Question paper assigned: ${qp.qp_uid}`,
    `You are the setter for "${title}" (${qpCode}, Sem ${semester}, ${academicYear})${dueDate ? `, due ${dueDate}` : ''}.`, qp);
  await send([reviewerId], 'QP_ASSIGNED', `Assigned as reviewer: ${qp.qp_uid}`,
    `You will review "${title}" (${qpCode}, Sem ${semester}, ${academicYear}) once the setter submits it.`, qp);
  return qp;
}

async function reassign(hod, id, { setterId, reviewerId, reason }, ip) {
  const newSetter = Number(setterId);
  const newReviewer = Number(reviewerId);
  if (!newSetter || !newReviewer) throw new ValidationError('Choose both a setter and a reviewer');
  if (newSetter === newReviewer) throw new ValidationError('The setter cannot review their own paper — choose a different reviewer');
  const staff = await assignableStaff(hod.departmentId);
  if (!staff.setters.some((s) => Number(s.id) === newSetter)) throw new ValidationError('The setter must be an active faculty member of your department');
  if (!staff.reviewers.some((r) => Number(r.id) === newReviewer)) throw new ValidationError('The reviewer must be an active faculty member or reviewer');

  const { qp, before } = await withTransaction(async (db) => {
    const row = await lockAllocation(db, id);
    if (!relationship(hod, row).isHod) throw new ForbiddenError('This paper belongs to another department');
    if (!REASSIGNABLE.includes(row.status)) throw new ValidationError('This paper is already in the approval chain and cannot be reassigned');
    if (Number(row.setter_id) === newSetter && Number(row.reviewer_id) === newReviewer) {
      throw new ValidationError('Nothing changed');
    }
    await db.query('UPDATE qp_allocations SET setter_id=$1, reviewer_id=$2, updated_at=now() WHERE id=$3',
      [newSetter, newReviewer, row.id]);
    await db.query(
      `INSERT INTO qp_actions(allocation_id, actor_id, stage, action, from_status, to_status, comments, revision_no)
       VALUES ($1,$2,'HOD','REASSIGNED',$3,$3,$4,$5)`,
      [row.id, hod.id, row.status, reason ? String(reason).slice(0, 2000) : null, row.revision_no]);
    await logAudit({ actorId: hod.id, action: 'QP_REASSIGNED', entityType: 'qp_allocation', entityId: row.id,
      metadata: { qpUid: row.qp_uid, setterId: newSetter, reviewerId: newReviewer }, ip }, db);
    return { qp: row, before: { setter: Number(row.setter_id), reviewer: Number(row.reviewer_id) } };
  });
  if (before.setter !== newSetter) {
    await send([newSetter], 'QP_ASSIGNED', `Question paper assigned: ${qp.qp_uid}`, `You are now the setter for "${qp.title}".`, qp);
  }
  if (before.reviewer !== newReviewer) {
    await send([newReviewer], 'QP_ASSIGNED', `Assigned as reviewer: ${qp.qp_uid}`, `You are now the reviewer for "${qp.title}".`, qp);
  }
}

function cleanContent(input) {
  const instructions = String(input.instructions || '').slice(0, 5000);
  const content = String(input.content || '').slice(0, 100000);
  const totalMarks = input.totalMarks === '' || input.totalMarks === undefined || input.totalMarks === null ? null : Number(input.totalMarks);
  const duration = input.durationMinutes === '' || input.durationMinutes === undefined || input.durationMinutes === null ? null : Number(input.durationMinutes);
  if (totalMarks !== null && (!Number.isFinite(totalMarks) || totalMarks <= 0 || totalMarks > 1000)) throw new ValidationError('Total marks must be between 1 and 1000');
  if (duration !== null && (!Number.isInteger(duration) || duration <= 0 || duration > 600)) throw new ValidationError('Duration must be 1-600 minutes');
  return { instructions, content, totalMarks, duration };
}

/** Setter saves the working draft. Locked while the paper is with the reviewer or later stages. */
async function saveDraft(user, id, input, ip) {
  const data = cleanContent(input);
  return withTransaction(async (db) => {
    const qp = await lockAllocation(db, id);
    if (Number(qp.setter_id) !== Number(user.id)) throw new ForbiddenError('Only the assigned setter can edit this paper');
    if (!EDITABLE.includes(qp.status)) throw new ValidationError('Editing is locked while the paper is under review or approval');
    await db.query(
      `UPDATE qp_allocations SET instructions=$1, content=$2, total_marks=$3, duration_minutes=$4, updated_at=now()
        WHERE id=$5`, [data.instructions, data.content, data.totalMarks, data.duration, qp.id]);
    if (qp.status === 'ASSIGNED') {
      await recordTransition(db, qp, { actorId: user.id, stage: 'SETTER', action: 'STARTED', to: 'IN_PROGRESS', ip });
    }
  });
}

async function submit(user, id, input, ip) {
  let result;
  await withTransaction(async (db) => {
    const qp = await lockAllocation(db, id);
    if (Number(qp.setter_id) !== Number(user.id)) throw new ForbiddenError('Only the assigned setter can submit this paper');
    if (!EDITABLE.includes(qp.status)) throw new ValidationError('This paper has already been submitted');
    if (input && input.content !== undefined) {
      const data = cleanContent(input);
      await db.query(
        `UPDATE qp_allocations SET instructions=$1, content=$2, total_marks=$3, duration_minutes=$4 WHERE id=$5`,
        [data.instructions, data.content, data.totalMarks, data.duration, qp.id]);
      Object.assign(qp, { instructions: data.instructions, content: data.content, total_marks: data.totalMarks, duration_minutes: data.duration });
    }
    if (!qp.content || !qp.content.trim()) throw new ValidationError('Add the paper content before submitting');
    const resubmission = qp.status === 'REVISION_REQUIRED';
    const revisionNo = qp.revision_no + 1;
    await db.query(
      `INSERT INTO qp_revisions(allocation_id, revision_no, instructions, content, total_marks, duration_minutes, submitted_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [qp.id, revisionNo, qp.instructions, qp.content, qp.total_marks, qp.duration_minutes, user.id]);
    const to = resubmission ? 'RESUBMITTED' : 'SUBMITTED_FOR_REVIEW';
    qp.revision_no = revisionNo;
    await recordTransition(db, qp, {
      actorId: user.id, stage: 'SETTER', action: resubmission ? 'RESUBMITTED' : 'SUBMITTED', to, ip,
      extraSql: `, revision_no=${revisionNo}, submitted_at=now()`
    });
    result = { qp, resubmission, revisionNo };
  });
  const { qp, resubmission, revisionNo } = result;
  await send([qp.reviewer_id], resubmission ? 'QP_RESUBMITTED' : 'QP_SUBMITTED',
    `${resubmission ? 'Resubmitted' : 'Submitted'} for review: ${qp.qp_uid}`,
    `"${qp.title}" revision ${revisionNo} is waiting for your review.`, qp);
  return result;
}

async function reviewerDecision(user, id, decision, comments, ip) {
  const text = String(comments || '').trim();
  if (!['APPROVE', 'CHANGES', 'REJECT'].includes(decision)) throw new ValidationError('Choose approve, request changes or reject');
  if (decision !== 'APPROVE' && !text) throw new ValidationError('Comments are required to request changes or reject a paper');
  // Reviewer approval goes straight to the HOD; the setter only acts again after a return or rejection.
  const to = { APPROVE: 'PENDING_HOD_APPROVAL', CHANGES: 'REVISION_REQUIRED', REJECT: 'REJECTED' }[decision];
  const action = { APPROVE: 'APPROVED', CHANGES: 'CHANGES_REQUESTED', REJECT: 'REJECTED' }[decision];
  const qp = await withTransaction(async (db) => {
    const row = await lockAllocation(db, id);
    if (Number(row.reviewer_id) !== Number(user.id)) throw new ForbiddenError('Only the assigned reviewer can review this paper');
    if (Number(row.setter_id) === Number(user.id)) throw new ForbiddenError('You cannot review a paper you set');
    if (!REVIEWABLE.includes(row.status)) throw new ValidationError('This paper is not waiting for review');
    await recordTransition(db, row, {
      actorId: user.id, stage: 'REVIEWER', action, to, comments: text || null, ip,
      extraSql: to === 'REJECTED' ? ', rejected_at=now()' : ''
    });
    return row;
  });
  const titles = {
    APPROVE: `Reviewer approved: ${qp.qp_uid}`,
    CHANGES: `Revision required: ${qp.qp_uid}`,
    REJECT: `Rejected by reviewer: ${qp.qp_uid}`
  };
  const bodies = {
    APPROVE: `"${qp.title}" was approved by the reviewer and is now with the HOD.`,
    CHANGES: `The reviewer requested changes: ${text}. Editing is unlocked — revise and resubmit.`,
    REJECT: `The reviewer rejected "${qp.title}": ${text}`
  };
  await send([qp.setter_id], `QP_REVIEW_${decision}`, titles[decision], bodies[decision], qp);
  if (decision === 'APPROVE') {
    await send(await usersWithRole('DEPARTMENT_HEAD', qp.department_id), 'QP_PENDING_HOD',
      `Pending HOD approval: ${qp.qp_uid}`, `"${qp.title}" passed review and needs your approval.`, qp);
  } else if (decision === 'REJECT') {
    await send(await usersWithRole('DEPARTMENT_HEAD', qp.department_id), 'QP_REVIEW_REJECT', titles.REJECT, bodies.REJECT, qp);
  }
}

/** Legacy: papers approved by the reviewer before approval went straight to the HOD. */
async function forward(user, id, ip) {
  const qp = await withTransaction(async (db) => {
    const row = await lockAllocation(db, id);
    const rel = relationship(user, row);
    if (!rel.isSetter && !rel.isHod) throw new ForbiddenError('Only the setter or HOD can forward this paper');
    if (row.status !== 'REVIEWER_APPROVED') throw new ValidationError('Only a reviewer-approved paper can be forwarded');
    await recordTransition(db, row, {
      actorId: user.id, stage: rel.isSetter ? 'SETTER' : 'HOD', action: 'FORWARDED', to: 'PENDING_HOD_APPROVAL', ip
    });
    return row;
  });
  await send(await usersWithRole('DEPARTMENT_HEAD', qp.department_id), 'QP_PENDING_HOD',
    `Pending HOD approval: ${qp.qp_uid}`, `"${qp.title}" passed review and needs your approval.`, qp);
}

/** HOD / COE / Dean decision. decision: APPROVE | RETURN | REJECT. */
const STAGES = {
  HOD: { role: 'DEPARTMENT_HEAD', from: 'PENDING_HOD_APPROVAL', next: 'PENDING_COE_APPROVAL' },
  COE: { role: 'CONTROLLER', from: 'PENDING_COE_APPROVAL', next: 'PENDING_DEAN_APPROVAL' },
  DEAN: { role: 'DEAN', from: 'PENDING_DEAN_APPROVAL', next: 'APPROVED' }
};

async function stageDecision(user, stage, id, decision, comments, ip) {
  const cfg = STAGES[stage];
  if (!cfg) throw new ValidationError('Unknown approval stage');
  const text = String(comments || '').trim();
  if (!['APPROVE', 'RETURN', 'REJECT'].includes(decision)) throw new ValidationError('Choose approve, return for revision or reject');
  if (decision !== 'APPROVE' && !text) throw new ValidationError('Comments are required to return or reject a paper');
  const to = decision === 'APPROVE' ? cfg.next : decision === 'RETURN' ? 'REVISION_REQUIRED' : 'REJECTED';
  const action = decision === 'APPROVE' ? 'APPROVED' : decision === 'RETURN' ? 'CHANGES_REQUESTED' : 'REJECTED';
  const qp = await withTransaction(async (db) => {
    const row = await lockAllocation(db, id);
    if (user.role !== cfg.role) throw new ForbiddenError(`Only the ${stage} can decide at this stage`);
    if (stage === 'HOD' && !relationship(user, row).isHod) throw new ForbiddenError('This paper belongs to another department');
    if (row.status !== cfg.from) throw new ValidationError(`This paper is not pending ${stage} approval`);
    let extra = '';
    if (to === 'APPROVED') extra = ', approved_at=now()';
    if (to === 'REJECTED') extra = ', rejected_at=now()';
    await recordTransition(db, row, { actorId: user.id, stage, action, to, comments: text || null, ip, extraSql: extra });
    return row;
  });

  const hods = await usersWithRole('DEPARTMENT_HEAD', qp.department_id);
  if (decision === 'RETURN') {
    await send([qp.setter_id, qp.reviewer_id], 'QP_REVISION_REQUIRED', `Revision required (${stage}): ${qp.qp_uid}`,
      `${stage} returned "${qp.title}" for revision: ${text}. Editing is unlocked for the setter.`, qp);
    return;
  }
  if (decision === 'REJECT') {
    await send([qp.setter_id, qp.reviewer_id, ...hods], 'QP_REJECTED', `Rejected by ${stage}: ${qp.qp_uid}`,
      `"${qp.title}" was rejected: ${text}`, qp);
    return;
  }
  if (to === 'PENDING_COE_APPROVAL') {
    await send(await usersWithRole('CONTROLLER'), 'QP_PENDING_COE', `Forwarded to COE: ${qp.qp_uid}`,
      `The HOD approved "${qp.title}". It is pending COE approval.`, qp);
    await send([qp.setter_id], 'QP_FORWARDED_COE', `Forwarded to COE: ${qp.qp_uid}`, `The HOD approved "${qp.title}" and forwarded it to the COE.`, qp);
  } else if (to === 'PENDING_DEAN_APPROVAL') {
    await send(await usersWithRole('DEAN'), 'QP_PENDING_DEAN', `Pending Dean approval: ${qp.qp_uid}`,
      `The COE approved "${qp.title}". Final approval is pending with you.`, qp);
    await send([qp.setter_id, ...hods], 'QP_COE_APPROVED', `COE approved: ${qp.qp_uid}`, `"${qp.title}" is now with the Dean.`, qp);
  } else if (to === 'APPROVED') {
    await send([qp.setter_id, qp.reviewer_id, ...hods, ...(await usersWithRole('CONTROLLER'))], 'QP_APPROVED',
      `Final approval: ${qp.qp_uid}`, `The Dean gave final approval to "${qp.title}".`, qp);
  }
}

async function veto(user, id, reason, ip) {
  const text = String(reason || '').trim();
  if (!text) throw new ValidationError('A reason is required to veto a paper');
  const qp = await withTransaction(async (db) => {
    const row = await lockAllocation(db, id);
    if (!canVeto(user, row)) throw new ForbiddenError('You do not have veto control over this paper at its current stage');
    const stage = user.role === 'CONTROLLER' ? 'COE' : 'ADMIN';
    await recordTransition(db, row, { actorId: user.id, stage, action: 'VETOED', to: 'REJECTED', comments: text, ip, extraSql: ', rejected_at=now()' });
    return row;
  });
  await send([qp.setter_id, qp.reviewer_id, ...(await usersWithRole('DEPARTMENT_HEAD', qp.department_id))],
    'QP_VETOED', `Vetoed: ${qp.qp_uid}`, `"${qp.title}" was vetoed by ${user.fullName}: ${text}`, qp);
}

/** Re-notify whoever holds each pending paper. Returns the number of reminders sent. */
async function remindPending({ departmentId } = {}) {
  const pending = await listAllocations({
    departmentId,
    statuses: ['SUBMITTED_FOR_REVIEW', 'RESUBMITTED', 'REVIEWER_APPROVED', 'PENDING_HOD_APPROVAL', 'PENDING_COE_APPROVAL', 'PENDING_DEAN_APPROVAL']
  });
  const coe = await usersWithRole('CONTROLLER');
  const dean = await usersWithRole('DEAN');
  let sent = 0;
  for (const qp of pending) {
    let who = [];
    if (REVIEWABLE.includes(qp.status)) who = [qp.reviewer_id];
    else if (qp.status === 'REVIEWER_APPROVED') who = [qp.setter_id];
    else if (qp.status === 'PENDING_HOD_APPROVAL') who = await usersWithRole('DEPARTMENT_HEAD', qp.department_id);
    else if (qp.status === 'PENDING_COE_APPROVAL') who = coe;
    else if (qp.status === 'PENDING_DEAN_APPROVAL') who = dean;
    await send(who, 'QP_REMINDER', `Action pending: ${qp.qp_uid}`,
      `"${qp.title}" is ${STATUS_LABELS[qp.status].toLowerCase()} and needs your attention.`, qp);
    sent += who.length;
  }
  return sent;
}

// --- Statistics (IQAC-style) ------------------------------------------------------------

async function statistics({ departmentId, academicYear, semester } = {}) {
  const params = [];
  const where = [];
  if (departmentId) { params.push(departmentId); where.push(`q.department_id = $${params.length}`); }
  if (academicYear && validAcademicYear(academicYear)) { params.push(academicYear); where.push(`q.academic_year = $${params.length}`); }
  if (semester && /^\d+$/.test(String(semester))) { params.push(Number(semester)); where.push(`q.semester = $${params.length}`); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const [byStatus, summary, byDept, stageActions, years] = await Promise.all([
    query(`SELECT q.status, count(*)::int AS n FROM qp_allocations q ${w} GROUP BY q.status`, params),
    query(`SELECT count(*)::int AS total,
                  count(*) FILTER (WHERE q.revision_no > 0)::int AS submitted,
                  count(*) FILTER (WHERE q.status IN ('SUBMITTED_FOR_REVIEW','RESUBMITTED'))::int AS pending_review,
                  count(*) FILTER (WHERE q.status = 'REVISION_REQUIRED')::int AS revision_required,
                  count(*) FILTER (WHERE q.status = 'APPROVED')::int AS approved,
                  count(*) FILTER (WHERE q.status = 'REJECTED')::int AS rejected,
                  count(*) FILTER (WHERE q.due_date < current_date
                                   AND q.status IN ('ASSIGNED','IN_PROGRESS','REVISION_REQUIRED'))::int AS overdue,
                  round(avg(EXTRACT(EPOCH FROM (q.approved_at - q.created_at)) / 86400)
                        FILTER (WHERE q.approved_at IS NOT NULL)::numeric, 1) AS avg_days_to_approval,
                  round(avg(q.revision_no) FILTER (WHERE q.revision_no > 0)::numeric, 2) AS avg_revisions
             FROM qp_allocations q ${w}`, params),
    query(`SELECT d.code AS department_code, d.name AS department_name,
                  count(q.id)::int AS total,
                  count(q.id) FILTER (WHERE q.revision_no > 0)::int AS submitted,
                  count(q.id) FILTER (WHERE q.status IN ('SUBMITTED_FOR_REVIEW','RESUBMITTED'))::int AS pending_review,
                  count(q.id) FILTER (WHERE q.status = 'REVISION_REQUIRED')::int AS revision_required,
                  count(q.id) FILTER (WHERE q.status IN ('REVIEWER_APPROVED','PENDING_HOD_APPROVAL','PENDING_COE_APPROVAL','PENDING_DEAN_APPROVAL'))::int AS in_approval,
                  count(q.id) FILTER (WHERE q.status = 'APPROVED')::int AS approved,
                  count(q.id) FILTER (WHERE q.status = 'REJECTED')::int AS rejected
             FROM qp_allocations q JOIN departments d ON d.id = q.department_id
             ${w} GROUP BY d.code, d.name ORDER BY d.code`, params),
    query(`SELECT a.stage, a.action, count(*)::int AS n
             FROM qp_actions a JOIN qp_allocations q ON q.id = a.allocation_id
             ${w ? `${w} AND` : 'WHERE'} a.action IN ('APPROVED','CHANGES_REQUESTED','REJECTED','VETOED')
            GROUP BY a.stage, a.action`, params),
    query(`SELECT DISTINCT academic_year FROM qp_allocations ORDER BY academic_year DESC`)
  ]);
  const statusCounts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  byStatus.rows.forEach((r) => { statusCounts[r.status] = r.n; });
  const s = summary.rows[0];
  const pendingByLevel = {
    Setter: statusCounts.ASSIGNED + statusCounts.IN_PROGRESS + statusCounts.REVISION_REQUIRED,
    Reviewer: statusCounts.SUBMITTED_FOR_REVIEW + statusCounts.RESUBMITTED,
    'Awaiting forward': statusCounts.REVIEWER_APPROVED,
    HOD: statusCounts.PENDING_HOD_APPROVAL,
    COE: statusCounts.PENDING_COE_APPROVAL,
    Dean: statusCounts.PENDING_DEAN_APPROVAL
  };
  const decisions = {};
  for (const r of stageActions.rows) {
    decisions[r.stage] = decisions[r.stage] || { APPROVED: 0, CHANGES_REQUESTED: 0, REJECTED: 0, VETOED: 0 };
    decisions[r.stage][r.action] = r.n;
  }
  return {
    statusCounts,
    summary: {
      total: s.total, submitted: s.submitted, pendingReview: s.pending_review, revisionRequired: s.revision_required,
      approved: s.approved, rejected: s.rejected, overdue: s.overdue,
      avgDaysToApproval: s.avg_days_to_approval === null ? null : Number(s.avg_days_to_approval),
      avgRevisions: s.avg_revisions === null ? null : Number(s.avg_revisions),
      completionRate: s.total ? Math.round((s.approved / s.total) * 100) : 0
    },
    pendingByLevel,
    byDepartment: byDept.rows,
    decisions,
    academicYears: years.rows.map((r) => r.academic_year)
  };
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const str = v instanceof Date ? v.toISOString() : String(v);
  return /[",\n\r]/.test(str) || /^[=+\-@]/.test(str) ? `"${str.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"` : str;
}

async function reportCsv(filters) {
  const rows = await listAllocations(filters);
  const header = ['QP ID', 'Title', 'Code', 'Semester', 'Academic Year', 'Department', 'Setter', 'Reviewer',
    'Status', 'Revisions', 'Due Date', 'Overdue', 'Submitted At', 'Approved At', 'Rejected At', 'Allocated At'];
  const lines = [header.join(',')];
  for (const r of rows) {
    lines.push([r.qp_uid, r.title, r.qp_code, r.semester, r.academic_year, r.department_code, r.setter_name, r.reviewer_name,
      STATUS_LABELS[r.status], r.revision_no, r.due_date ? new Date(r.due_date).toISOString().slice(0, 10) : '',
      r.is_overdue ? 'YES' : 'NO', r.submitted_at, r.approved_at, r.rejected_at, r.created_at].map(csvCell).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

module.exports = {
  STATUS_LABELS, STATUSES, STATUS_TONES, EDITABLE, REVIEWABLE,
  validAcademicYear, buildUid,
  getAllocation, listAllocations, listActions, listRevisions, assignableStaff,
  relationship, assertCanView, canSeeContent, availableActions, canVeto,
  allocate, reassign, saveDraft, submit, reviewerDecision, forward, stageDecision, veto,
  remindPending, statistics, reportCsv
};
