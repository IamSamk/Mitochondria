# Role-Permission Matrix (draft v3)

## Question paper allocation workflow (v3)

Roles: **Super Admin**, **Admin** (with sub-role), **Faculty** (setter), **Reviewer**, **HOD** (`DEPARTMENT_HEAD`), **COE** (`CONTROLLER`), **Dean**. Role codes are unchanged for data compatibility; the UI shows the new labels.

| Capability | Super Admin | Admin (sub-role) | Faculty | Reviewer | HOD | COE | Dean |
|---|---|---|---|---|---|---|---|
| Allocate / reassign a paper to setter + reviewer | — | — | — | — | own dept | — | — |
| Edit paper content (only while Assigned / In Progress / Revision Required) | — | — | as setter | — | — | — | — |
| Submit / resubmit to reviewer | — | — | as setter | — | — | — | — |
| Approve / request modifications / reject (comments required) | — | — | as assigned reviewer, never own paper | as assigned reviewer | — | — | — |
| Forward a reviewer-approved paper | — | — | as setter | — | own dept | — | — |
| HOD approval / return / reject | — | — | — | — | own dept | — | — |
| COE approval / return / reject | — | — | — | — | — | ✔ | — |
| Final approval / return / reject | — | — | — | — | — | — | ✔ |
| Veto (reject with reason) | any stage | Exam Operations: before final approval | — | — | — | any stage | — |
| Read paper content | ✔ | — (metadata only) | own | assigned | own dept | ✔ | ✔ |
| QP tracking dashboard | ✔ | General, Exam Ops, Auditor | — | — | own dept | ✔ | ✔ |
| IQAC statistics + CSV export | ✔ | General, Exam Ops, Auditor | — | — | own dept | ✔ | ✔ |
| View other roles' areas (COE, HOD, Faculty, Reviewer, Printing, Verifier) | read-only: pages open with a banner; writes and secure downloads return 403 | — | — | — | — | — | — |
| Send pending-action reminders | ✔ | — | — | — | own dept | ✔ | ✔ |

Admin sub-roles (`users.admin_sub_role`): **GENERAL** (users, students, academics, audit, QP tracking/reports), **USER_MANAGER** (users, students), **ACADEMIC_MANAGER** (departments/courses), **EXAM_OPERATIONS** (QP tracking/reports, veto), **AUDITOR** (audit log, QP tracking/reports; read-only). Only a Super Admin can create or modify Admin / Super Admin accounts, reset their passwords, or change sub-roles. Role and sub-role changes apply on the user's next request.

QP status flow: `ASSIGNED → IN_PROGRESS → SUBMITTED_FOR_REVIEW → (REVISION_REQUIRED → RESUBMITTED)* → REVIEWER_APPROVED → PENDING_HOD_APPROVAL → PENDING_COE_APPROVAL → PENDING_DEAN_APPROVAL → APPROVED`, with `REJECTED` reachable from review, any approval stage, or a veto; HOD/COE/Dean "return" sends the paper back to `REVISION_REQUIRED`. Every transition is a row in `qp_actions`; every submission a row in `qp_revisions`. A database `CHECK` prevents setter = reviewer.

## Earlier matrix (exam operations)

Decisions confirmed by the team: multiple paper sets (A/B/C); separate Reviewer, Printing Coordinator and Marks Verifier; **no** separate Answer Script Coordinator (Controller does it); one evaluator per script with student ID visible; staff-only results (no student portal). The **Subject Head** and **Department Head** supervise the same department scope; the subject head acts (approves/vetoes), while the department head is read-only apart from comments.

Legend: ✔ allowed, own = only own records / assigned courses / own department, — denied.

| Capability | Admin | Controller | Faculty | Reviewer | Printing | Verifier | Subject Head | Dept. Head |
|---|---|---|---|---|---|---|---|---|
| Manage users / roles / deactivate | ✔ | — | — | — | — | — | — | — |
| Manage student registry (add/edit/deactivate) | ✔ | — | — | — | — | — | — | — |
| View/update own profile, change own password | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ |
| Manage departments, courses, faculty-course assignment | ✔ | — | — | — | — | — | — | — |
| View audit log | ✔ | — | — | — | — | — | — | — |
| Create/edit examinations, deadlines | — | ✔ | — | — | — | — | — | — |
| Create/edit questions | — | — | own courses | — | — | — | — | — |
| View answer keys | — | — | own courses | — | — | — | — | — |
| Assemble paper sets, save drafts repeatedly, submit, revise | — | — | own courses | — | — | — | — | — |
| Finalize own approved paper | — | — | own paper | — | — | — | — | — |
| Approve / reject papers (reviewer stage) | — | — | — | ✔ | — | — | — | — |
| Head-approve a submission into the reviewer queue | — | — | — | — | — | — | own dept | — |
| Veto a paper before release (clears finalization) | — | — | — | — | — | — | own dept | — |
| Comment on papers / individual questions | ✔ | ✔ | own dept | ✔ | — | — | own dept | own dept |
| Release approved + finalized version for printing | — | ✔ | — | — | — | — | — | — |
| Download paper PDF (role/status-gated) | ✔ | ✔ | own paper | reviewable sets | released only | — | own dept, non-draft | own dept, non-draft |
| Review unauthorised download attempts, clear freeze | ✔ | — | own paper | — | — | — | — | — |
| Set optional paper download password | ✔ | — | own paper | — | — | — | — | — |
| Upload / verify / allocate scripts | — | ✔ | — | — | — | — | — | — |
| View scripts | — | ✔ | allocated only | — | — | ✔ (read) | — | — |
| Enter marks / submit evaluation | — | — | allocated only | — | — | — | — | — |
| Enter/import/edit direct exam marksheets | — | — | own courses | — | — | — | — | — |
| View department marksheets (read-only) | — | — | — | — | — | — | own dept | own dept |
| Generate/edit seating and invigilation | — | — | own courses | — | — | — | — | — |
| View department seating and invigilation | — | — | — | — | — | — | own dept | own dept |
| Verify marks, request correction | — | — | — | — | — | ✔ | — | — |
| Finalize marks, reopen with reason | — | ✔ | — | — | — | ✔ (verify step) | — | — |
| Reports / mark sheets / CSV | — | ✔ | own evaluations | — | — | ✔ | own dept (read) | own dept (read) |

- **Contributed question pool** (submit/review/score/assemble) | — | ✔ | own courses | ✔ (score) | — | — | own dept | own dept (read) |
- **Revaluation applications** | — | open/close windows | — | — | — | review | — | — |
- **Revaluation requests** | — | review | review | — | — | review | — | — |
- **Student portal** (exams/results/seat/notifications/announcements/revaluation) | — | — | — | — | — | — | — | — |
- **Announcements** | ✔ | ✔ | ✔ | — | — | — | ✔ | ✔ (read) |
- **Exam timetable solver** | — | ✔ | ✔ | — | — | — | — | — |
- **Seating templates & optimal placement** | — | — | ✔ | — | — | — | — | — | the Verifier verifies a submitted evaluation or sends it back with a reason, and the Controller finalizes verified marks or reopens finalized ones with a reason. Student registry records are managed by Admin and are never sign-in accounts (no student portal). Paper status flow: `DRAFT → SUBMITTED → UNDER_REVIEW → APPROVED → RELEASED_FOR_PRINTING`, with subject-head veto possible at `SUBMITTED`/`UNDER_REVIEW`/`APPROVED`; the teacher finalizes an `APPROVED` paper before the controller can release it.

Student portal: the `STUDENT` role is scoped to its own record — upcoming exams in the department, published results, assigned seat, notifications, and revaluation applications. Heads and faculty have no access to student portal routes or data.
