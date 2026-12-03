-- 011_qp_allocation_workflow.sql
-- Role-based access additions (Super Admin, Dean, admin sub-roles) and the
-- HOD-driven question paper allocation workflow:
--   Setter (Faculty) -> Reviewer -> HOD -> COE -> Dean
-- Every transition is recorded in qp_actions; every submission snapshot in qp_revisions.

-- Admin sub-roles (NULL for non-admin accounts). Permissions per sub-role live in config/permissions.js.
ALTER TABLE users
  ADD COLUMN admin_sub_role text
  CHECK (admin_sub_role IS NULL OR admin_sub_role IN
         ('GENERAL','USER_MANAGER','ACADEMIC_MANAGER','EXAM_OPERATIONS','AUDITOR'));

-- Question paper allocations ---------------------------------------------------
CREATE TABLE qp_allocations (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  qp_uid           text NOT NULL UNIQUE,              -- human-readable unique identifier
  title            text NOT NULL CHECK (length(trim(title)) BETWEEN 3 AND 200),
  qp_code          text NOT NULL CHECK (qp_code ~ '^[A-Z0-9][A-Z0-9_-]{1,29}$'),
  semester         smallint NOT NULL CHECK (semester BETWEEN 1 AND 12),
  academic_year    text NOT NULL CHECK (academic_year ~ '^[0-9]{4}-[0-9]{2}$'),
  department_id    bigint NOT NULL REFERENCES departments(id),
  course_id        bigint REFERENCES courses(id),
  setter_id        bigint NOT NULL REFERENCES users(id),
  reviewer_id      bigint NOT NULL REFERENCES users(id),
  allocated_by     bigint NOT NULL REFERENCES users(id),
  due_date         date,
  status           text NOT NULL DEFAULT 'ASSIGNED'
                   CHECK (status IN ('ASSIGNED','IN_PROGRESS','SUBMITTED_FOR_REVIEW','REVISION_REQUIRED',
                                     'RESUBMITTED','REVIEWER_APPROVED','PENDING_HOD_APPROVAL',
                                     'PENDING_COE_APPROVAL','PENDING_DEAN_APPROVAL','APPROVED','REJECTED')),
  -- Paper content, editable by the setter only while editing is unlocked.
  instructions     text,
  content          text,
  total_marks      numeric(6,2) CHECK (total_marks IS NULL OR total_marks > 0),
  duration_minutes integer CHECK (duration_minutes IS NULL OR duration_minutes > 0),
  revision_no      integer NOT NULL DEFAULT 0,
  submitted_at     timestamptz,
  approved_at      timestamptz,
  rejected_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  -- A setter can never review their own paper.
  CONSTRAINT qp_setter_not_reviewer CHECK (setter_id <> reviewer_id),
  -- Title + code + semester + academic year identify a question paper.
  CONSTRAINT uq_qp_identity UNIQUE (title, qp_code, semester, academic_year)
);
CREATE INDEX idx_qp_alloc_department ON qp_allocations(department_id, status);
CREATE INDEX idx_qp_alloc_setter ON qp_allocations(setter_id);
CREATE INDEX idx_qp_alloc_reviewer ON qp_allocations(reviewer_id);
CREATE INDEX idx_qp_alloc_status ON qp_allocations(status);

-- Immutable snapshot of the paper at every (re)submission.
CREATE TABLE qp_revisions (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  allocation_id    bigint NOT NULL REFERENCES qp_allocations(id),
  revision_no      integer NOT NULL CHECK (revision_no > 0),
  instructions     text,
  content          text NOT NULL,
  total_marks      numeric(6,2),
  duration_minutes integer,
  submitted_by     bigint NOT NULL REFERENCES users(id),
  submitted_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (allocation_id, revision_no)
);

-- Approval / rejection / workflow record for every stage.
CREATE TABLE qp_actions (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  allocation_id bigint NOT NULL REFERENCES qp_allocations(id),
  actor_id      bigint NOT NULL REFERENCES users(id),
  stage         text NOT NULL CHECK (stage IN ('HOD','SETTER','REVIEWER','COE','DEAN','ADMIN')),
  action        text NOT NULL CHECK (action IN ('ASSIGNED','REASSIGNED','STARTED','SUBMITTED','RESUBMITTED',
                                                'APPROVED','CHANGES_REQUESTED','REJECTED','FORWARDED','VETOED')),
  from_status   text,
  to_status     text NOT NULL,
  comments      text,
  revision_no   integer,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (action NOT IN ('CHANGES_REQUESTED','REJECTED','VETOED') OR length(trim(coalesce(comments, ''))) > 0)
);
CREATE INDEX idx_qp_actions_allocation ON qp_actions(allocation_id, created_at);
CREATE INDEX idx_qp_actions_actor ON qp_actions(actor_id);
