// Role-based access (Super Admin, Admin sub-roles, Dean, HOD, COE) and the HOD-driven
// question paper allocation -> review -> approval hierarchy, with notifications and statistics.
const { extractCsrf, loginAs } = require('../helpers');
const { query, pool } = require('../../config/database');

jest.setTimeout(90000);
afterAll(() => pool.end());

async function signedIn(email, password) {
  const { agent, res } = await loginAs(email, password);
  expect(res.status).toBe(302);
  const csrf = extractCsrf((await agent.get('/dashboard')).text);
  expect(csrf).toBeTruthy();
  return { agent, csrf };
}

const post = (who, path, body = {}) => who.agent.post(path).type('form').send({ _csrf: who.csrf, ...body });
const userId = async (email) => Number((await query('SELECT id FROM users WHERE email=$1', [email])).rows[0].id);
const statusOf = async (id) => (await query('SELECT status FROM qp_allocations WHERE id=$1', [id])).rows[0].status;
const flashOf = async (who, id) => {
  const page = await who.agent.get(`/qp/${id}`);
  return (page.text.match(/class="alert alert-(\w+)" role="alert">([^<]*)</) || []).slice(1);
};
const notes = async (email, type) => (await query(
  `SELECT n.* FROM notifications n JOIN users u ON u.id=n.user_id WHERE u.email=$1 AND n.type=$2 ORDER BY n.id`,
  [email, type])).rows;

describe('role-based access control', () => {
  it('gives each new role its own login and dashboard', async () => {
    for (const email of ['superadmin@college.test', 'dean@college.test', 'useradmin@college.test',
      'academicadmin@college.test', 'examadmin@college.test', 'auditor@college.test']) {
      const { agent } = await signedIn(email);
      const dash = await agent.get('/dashboard');
      expect({ email, status: dash.status }).toEqual({ email, status: 200 });
    }
  });

  it.each([
    // [email, path, expected status]
    ['superadmin@college.test', '/admin/users', 200],
    ['superadmin@college.test', '/admin/users/sub-roles', 200],
    ['superadmin@college.test', '/admin/audit', 200],
    ['superadmin@college.test', '/qp/tracking', 200],
    ['admin@college.test', '/admin/users/sub-roles', 403],
    ['useradmin@college.test', '/admin/users', 200],
    ['useradmin@college.test', '/admin/students', 200],
    ['useradmin@college.test', '/admin/audit', 403],
    ['useradmin@college.test', '/admin/academics', 403],
    ['useradmin@college.test', '/qp/tracking', 403],
    ['useradmin@college.test', '/qp', 403],
    ['academicadmin@college.test', '/admin/academics', 200],
    ['academicadmin@college.test', '/admin/users', 403],
    ['examadmin@college.test', '/qp/tracking', 200],
    ['examadmin@college.test', '/admin/users', 403],
    ['auditor@college.test', '/admin/audit', 200],
    ['auditor@college.test', '/qp/tracking', 200],
    ['auditor@college.test', '/admin/students', 403],
    ['dean@college.test', '/qp', 200],
    ['dean@college.test', '/qp/tracking', 200],
    ['dean@college.test', '/admin/users', 403],
    ['dean@college.test', '/controller/exams', 403],
    ['depthead@college.test', '/qp/allocate', 200],
    ['faculty1@college.test', '/qp/allocate', 403],
    ['faculty1@college.test', '/qp/tracking', 403],
    ['controller@college.test', '/qp/allocate', 403],
    ['reviewer@college.test', '/qp', 200],
    ['printing@college.test', '/qp', 403],
    ['student1@college.test', '/qp', 403]
  ])('%s GET %s -> %i', async (email, path, expected) => {
    const { agent } = await signedIn(email);
    expect((await agent.get(path)).status).toBe(expected);
  });

  it('lets only a Super Admin create admin accounts and assign sub-roles', async () => {
    const stamp = Date.now();
    const adminRole = (await query(`SELECT id FROM roles WHERE code='ADMIN'`)).rows[0].id;
    const general = await signedIn('admin@college.test');
    const denied = await post(general, '/admin/users', {
      email: `blocked.${stamp}@college.test`, fullName: 'Blocked Admin', roleId: adminRole, password: 'Secret@1234'
    });
    expect(denied.status).toBe(422);
    expect(denied.text).toContain('Only a Super Admin');

    const sa = await signedIn('superadmin@college.test');
    const ok = await post(sa, '/admin/users', {
      email: `auditor.${stamp}@college.test`, fullName: 'New Auditor', roleId: adminRole,
      password: 'Secret@1234', adminSubRole: 'AUDITOR'
    });
    expect(ok.status).toBe(302);
    const created = (await query('SELECT id, admin_sub_role FROM users WHERE email=$1', [`auditor.${stamp}@college.test`])).rows[0];
    expect(created.admin_sub_role).toBe('AUDITOR');

    // Sub-role change takes effect on the next request, without re-login.
    const newbie = await signedIn(`auditor.${stamp}@college.test`, 'Secret@1234');
    expect((await newbie.agent.get('/admin/users')).status).toBe(403);
    expect((await post(sa, `/admin/users/${created.id}/sub-role`, { adminSubRole: 'USER_MANAGER' })).status).toBe(302);
    expect((await newbie.agent.get('/admin/users')).status).toBe(200);
    expect((await newbie.agent.get('/admin/audit')).status).toBe(403);
  });

  it('gives a Super Admin read-only access to every other role area', async () => {
    const BANNER = 'As Super Admin you can see this area';
    const sa = await signedIn('superadmin@college.test');
    for (const path of ['/controller/exams', '/controller/results', '/faculty/papers', '/faculty/questions',
      '/reviewer/papers', '/printing/papers', '/verifier/marks', '/head/papers', '/revaluation']) {
      const page = await sa.agent.get(path);
      expect({ path, status: page.status }).toEqual({ path, status: 200 });
      expect(page.text).toContain(BANNER);
    }
    // Sidebar lists the read-only areas.
    expect((await sa.agent.get('/dashboard')).text).toContain('COE: Examinations');
    // Admin areas are full access, so no read-only banner there.
    expect((await sa.agent.get('/admin/users')).text).not.toContain(BANNER);
    // Writes and secure downloads stay with the real role holder.
    const exams = await query('SELECT count(*)::int n FROM examinations');
    const write = await post(sa, '/controller/exams', { name: 'Should not exist' });
    expect(write.status).toBe(403);
    expect(write.text).toContain('read-only access');
    expect((await query('SELECT count(*)::int n FROM examinations')).rows[0].n).toBe(exams.rows[0].n);
    expect((await post(sa, '/faculty/questions', { body: 'x' })).status).toBe(403);
    expect((await sa.agent.get('/printing/papers/1/download')).status).toBe(403);
    // Student portal has no records of its own for a Super Admin: send them to the registry.
    const student = await sa.agent.get('/student/exams');
    expect(student.status).toBe(302);
    expect(student.headers.location).toBe('/admin/students');
  });
});

describe('question paper allocation, review and approval hierarchy', () => {
  const stamp = Date.now();
  const AY = '2026-27';
  let hod; let setter; let reviewer; let outsider; let coe; let dean; let examAdmin; let auditor;
  let paperId;

  beforeAll(async () => {
    [hod, setter, reviewer, outsider, coe, dean, examAdmin, auditor] = await Promise.all([
      'depthead@college.test', 'faculty1@college.test', 'faculty2@college.test', 'faculty3@college.test',
      'controller@college.test', 'dean@college.test', 'examadmin@college.test', 'auditor@college.test'
    ].map((email) => signedIn(email)));
  });

  const allocation = async (overrides = {}) => ({
    title: `Data Structures ESE ${stamp}`,
    qpCode: 'CS101-ESE',
    semester: 3,
    academicYear: AY,
    setterId: await userId('faculty1@college.test'),
    reviewerId: await userId('faculty2@college.test'),
    dueDate: '2027-01-31',
    ...overrides
  });

  it('validates allocation: no self-review, own-department setter, unique identity', async () => {
    const self = await post(hod, '/qp/allocate', await allocation({ reviewerId: await userId('faculty1@college.test') }));
    expect(self.status).toBe(422);
    expect(self.text).toContain('cannot review their own paper');

    const foreign = await post(hod, '/qp/allocate', await allocation({ setterId: await userId('faculty5@college.test') }));
    expect(foreign.status).toBe(422);
    expect(foreign.text).toContain('faculty member of your department');

    const badYear = await post(hod, '/qp/allocate', await allocation({ academicYear: '2026-29' }));
    expect(badYear.status).toBe(422);

    // Faculty cannot allocate.
    expect((await post(setter, '/qp/allocate', await allocation())).status).toBe(403);
  });

  it('allocates a paper with a unique identifier and notifies setter and reviewer', async () => {
    const res = await post(hod, '/qp/allocate', await allocation());
    expect(res.status).toBe(302);
    paperId = Number(res.headers.location.split('/').pop());
    const row = (await query('SELECT * FROM qp_allocations WHERE id=$1', [paperId])).rows[0];
    expect(row.status).toBe('ASSIGNED');
    expect(row.qp_uid).toBe(`QP-${AY}-S3-CS101-ESE-${String(paperId).padStart(4, '0')}`);

    const dup = await post(hod, '/qp/allocate', await allocation());
    expect(dup.status).toBe(422);
    expect(dup.text).toContain('already exists');

    expect((await notes('faculty1@college.test', 'QP_ASSIGNED')).some((n) => n.title.includes(row.qp_uid))).toBe(true);
    expect((await notes('faculty2@college.test', 'QP_ASSIGNED')).some((n) => n.title.includes(row.qp_uid))).toBe(true);

    // Both see it with the identifier; an unrelated faculty member does not.
    expect((await setter.agent.get('/qp')).text).toContain(row.qp_uid);
    expect((await reviewer.agent.get('/qp')).text).toContain(row.qp_uid);
    expect((await outsider.agent.get(`/qp/${paperId}`)).status).toBe(403);
    // The reviewer cannot edit or submit.
    await post(reviewer, `/qp/${paperId}/save`, { content: 'hijack' });
    expect((await query('SELECT content FROM qp_allocations WHERE id=$1', [paperId])).rows[0].content).toBeNull();
  });

  it('runs setter -> reviewer with edit lock, comments and resubmission', async () => {
    expect((await post(setter, `/qp/${paperId}/save`, { content: 'Q1. Define a stack. (5)', totalMarks: 50, durationMinutes: 120 })).status).toBe(302);
    expect(await statusOf(paperId)).toBe('IN_PROGRESS');

    // Reviewer cannot act before submission.
    await post(reviewer, `/qp/${paperId}/review`, { decision: 'APPROVE' });
    expect(await statusOf(paperId)).toBe('IN_PROGRESS');

    await post(setter, `/qp/${paperId}/submit`, { content: 'Q1. Define a stack. (5)\nQ2. Explain queues. (5)', totalMarks: 50, durationMinutes: 120 });
    expect(await statusOf(paperId)).toBe('SUBMITTED_FOR_REVIEW');
    expect((await notes('faculty2@college.test', 'QP_SUBMITTED')).length).toBeGreaterThan(0);

    // Editing is disabled while under review.
    await post(setter, `/qp/${paperId}/save`, { content: 'sneaky edit' });
    expect((await flashOf(setter, paperId))[1]).toContain('Editing is locked');
    expect((await query('SELECT content FROM qp_allocations WHERE id=$1', [paperId])).rows[0].content).not.toContain('sneaky');

    // Comments are mandatory to request modifications.
    await post(reviewer, `/qp/${paperId}/review`, { decision: 'CHANGES', comments: '' });
    expect((await flashOf(reviewer, paperId))[1]).toContain('Comments are required');
    expect(await statusOf(paperId)).toBe('SUBMITTED_FOR_REVIEW');

    await post(reviewer, `/qp/${paperId}/review`, { decision: 'CHANGES', comments: 'Add a question on trees.' });
    expect(await statusOf(paperId)).toBe('REVISION_REQUIRED');
    expect((await notes('faculty1@college.test', 'QP_REVIEW_CHANGES')).some((n) => n.body.includes('trees'))).toBe(true);

    // Editing restored; resubmission goes back to the reviewer.
    await post(setter, `/qp/${paperId}/submit`, { content: 'Q1. Stack (5)\nQ2. Queue (5)\nQ3. Binary trees (10)', totalMarks: 50, durationMinutes: 120 });
    expect(await statusOf(paperId)).toBe('RESUBMITTED');
    expect((await notes('faculty2@college.test', 'QP_RESUBMITTED')).length).toBeGreaterThan(0);
    const revisions = (await query('SELECT revision_no FROM qp_revisions WHERE allocation_id=$1 ORDER BY revision_no', [paperId])).rows;
    expect(revisions.map((r) => r.revision_no)).toEqual([1, 2]);

    // Reviewer sees the latest submitted snapshot.
    expect((await reviewer.agent.get(`/qp/${paperId}`)).text).toContain('Binary trees');

    // Reviewer approval goes straight to the HOD: the setter has nothing more to do.
    await post(reviewer, `/qp/${paperId}/review`, { decision: 'APPROVE' });
    expect(await statusOf(paperId)).toBe('PENDING_HOD_APPROVAL');
    expect((await notes('depthead@college.test', 'QP_PENDING_HOD')).length).toBeGreaterThan(0);
    expect((await setter.agent.get(`/qp/${paperId}`)).text).not.toContain('Forward for approval');
  });

  it('moves through HOD -> COE -> Dean, recording every decision and notifying each level', async () => {
    // COE cannot jump the queue.
    await post(coe, `/qp/${paperId}/coe`, { decision: 'APPROVE' });
    expect(await statusOf(paperId)).toBe('PENDING_HOD_APPROVAL');
    expect((await hod.agent.get(`/qp/${paperId}`)).text).toContain('Approve &amp; forward');

    await post(hod, `/qp/${paperId}/hod`, { decision: 'APPROVE', comments: 'Balanced paper.' });
    expect(await statusOf(paperId)).toBe('PENDING_COE_APPROVAL');
    expect((await notes('controller@college.test', 'QP_PENDING_COE')).length).toBeGreaterThan(0);
    expect((await notes('faculty1@college.test', 'QP_FORWARDED_COE')).length).toBeGreaterThan(0);

    // Return-for-revision from the COE requires comments.
    await post(coe, `/qp/${paperId}/coe`, { decision: 'RETURN', comments: '' });
    expect(await statusOf(paperId)).toBe('PENDING_COE_APPROVAL');
    await post(coe, `/qp/${paperId}/coe`, { decision: 'APPROVE' });
    expect(await statusOf(paperId)).toBe('PENDING_DEAN_APPROVAL');
    expect((await notes('dean@college.test', 'QP_PENDING_DEAN')).length).toBeGreaterThan(0);

    // Only the Dean gives final approval.
    await post(hod, `/qp/${paperId}/dean`, { decision: 'APPROVE' });
    expect(await statusOf(paperId)).toBe('PENDING_DEAN_APPROVAL');
    await post(dean, `/qp/${paperId}/dean`, { decision: 'APPROVE' });
    expect(await statusOf(paperId)).toBe('APPROVED');
    expect((await notes('faculty1@college.test', 'QP_APPROVED')).length).toBeGreaterThan(0);

    const actions = (await query('SELECT stage, action FROM qp_actions WHERE allocation_id=$1 ORDER BY id', [paperId])).rows
      .map((a) => `${a.stage}:${a.action}`);
    expect(actions).toEqual([
      'HOD:ASSIGNED', 'SETTER:STARTED', 'SETTER:SUBMITTED', 'REVIEWER:CHANGES_REQUESTED', 'SETTER:RESUBMITTED',
      'REVIEWER:APPROVED', 'HOD:APPROVED', 'COE:APPROVED', 'DEAN:APPROVED'
    ]);
    const page = await dean.agent.get(`/qp/${paperId}`);
    expect(page.status).toBe(200);
    expect(page.text).toContain('Balanced paper.');
  });

  it('enforces veto control by COE and permitted admin sub-roles', async () => {
    const make = async (title) => {
      const res = await post(hod, '/qp/allocate', await allocation({ title: `${title} ${stamp}` }));
      expect(res.status).toBe(302);
      return Number(res.headers.location.split('/').pop());
    };
    const a = await make('Veto by exam admin');
    const b = await make('Veto by COE');

    // Auditor (read-only sub-role) has no veto.
    expect((await post(auditor, `/qp/${a}/veto`, { reason: 'no' })).status).toBe(403);
    // Reason required.
    await post(examAdmin, `/qp/${a}/veto`, { reason: '' });
    expect(await statusOf(a)).toBe('ASSIGNED');
    await post(examAdmin, `/qp/${a}/veto`, { reason: 'Syllabus mismatch' });
    expect(await statusOf(a)).toBe('REJECTED');
    expect((await notes('faculty1@college.test', 'QP_VETOED')).length).toBeGreaterThan(0);

    await post(coe, `/qp/${b}/veto`, { reason: 'Exam cancelled' });
    expect(await statusOf(b)).toBe('REJECTED');
    // Rejected papers are locked for the setter.
    await post(setter, `/qp/${b}/save`, { content: 'after veto' });
    expect((await query('SELECT content FROM qp_allocations WHERE id=$1', [b])).rows[0].content).toBeNull();

    // An exam-ops admin cannot veto after final approval; the COE can.
    await post(examAdmin, `/qp/${paperId}/veto`, { reason: 'late' });
    expect(await statusOf(paperId)).toBe('APPROVED');
  });

  it('reports status statistics and exports an IQAC CSV', async () => {
    const page = await dean.agent.get(`/qp/tracking?academicYear=${AY}`);
    expect(page.status).toBe(200);
    for (const label of ['Total assigned', 'Pending review', 'Requiring modifications', 'Pending at each hierarchy level', 'Department-wise summary']) {
      expect(page.text).toContain(label);
    }
    const csv = await dean.agent.get(`/qp/tracking/report.csv?academicYear=${AY}`);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.text).toContain('QP ID,Title,Code,Semester');
    const uid = (await query('SELECT qp_uid FROM qp_allocations WHERE id=$1', [paperId])).rows[0].qp_uid;
    expect(csv.text).toContain(uid);

    // HOD statistics are scoped to their own department; ECE HOD sees none of these CSE papers.
    const ece = await signedIn('depthead.ece@college.test');
    const eceCsv = await ece.agent.get(`/qp/tracking/report.csv?academicYear=${AY}`);
    expect(eceCsv.status).toBe(200);
    expect(eceCsv.text).not.toContain(uid);
    expect((await ece.agent.get(`/qp/${paperId}`)).status).toBe(403);

    // Auditor can read tracking but sees metadata only, never paper content.
    const auditorView = await auditor.agent.get(`/qp/${paperId}`);
    expect(auditorView.status).toBe(200);
    expect(auditorView.text).not.toContain('Binary trees');
  });

  it('sends pending-approval reminders', async () => {
    const res = await post(hod, '/qp/allocate', await allocation({ title: `Reminder paper ${stamp}` }));
    const id = Number(res.headers.location.split('/').pop());
    await post(setter, `/qp/${id}/submit`, { content: 'Q1 (10)' });
    const before = (await notes('faculty2@college.test', 'QP_REMINDER')).length;
    expect((await post(coe, '/qp/tracking/remind')).status).toBe(302);
    expect((await notes('faculty2@college.test', 'QP_REMINDER')).length).toBeGreaterThan(before);
  });

  it('blocks self-review at the database level', async () => {
    const f1 = await userId('faculty1@college.test');
    await expect(query('UPDATE qp_allocations SET reviewer_id=$1 WHERE id=$2', [f1, paperId]))
      .rejects.toThrow(/qp_setter_not_reviewer/);
  });
});
