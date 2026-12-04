-- 012_paper_approval_chain.sql
-- Question papers built in the paper builder now follow the same chain as the
-- QP allocation workflow:
--   Setter -> Reviewer -> HOD -> COE -> Dean -> released for printing
-- A rejection at any step sends the paper back to the setter, who starts a new
-- version. The subject-head gate and the teacher's finalize step are retired.

ALTER TABLE paper_versions DROP CONSTRAINT IF EXISTS paper_versions_status_check;
ALTER TABLE paper_versions ADD CONSTRAINT paper_versions_status_check
  CHECK (status IN ('DRAFT','SUBMITTED','UNDER_REVIEW','PENDING_HOD','PENDING_COE','PENDING_DEAN',
                    'REJECTED','APPROVED','RELEASED_FOR_PRINTING','SUPERSEDED'));

-- Papers already in flight move onto the new chain:
--   waiting for the subject head  -> reviewer queue
--   reviewer-approved, unreleased -> HOD approval
UPDATE paper_versions SET status = 'UNDER_REVIEW' WHERE status = 'SUBMITTED';
UPDATE paper_versions SET status = 'PENDING_HOD', approved_at = NULL WHERE status = 'APPROVED';
