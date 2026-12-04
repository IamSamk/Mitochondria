// Approval queue for one stage of the builder-paper chain (COE or Dean):
// list the papers waiting at the stage, view one, approve or reject it, download its PDF.
const fs = require('fs');
const express = require('express');
const { body, validationResult } = require('express-validator');
const { requireAuth } = require('../../middleware/auth.middleware');
const { requireRole } = require('../../middleware/role.middleware');
const { asyncHandler } = require('../../middleware/async.middleware');
const { setFlash } = require('../../middleware/flash.middleware');
const { NotFoundError, ValidationError } = require('../../config/errors');
const papers = require('../question-papers/question-papers.service');
const collab = require('../paper-collab/paper-collab.service');

const errorsOf = (req) => validationResult(req).array().map((e) => e.msg);
const ORDER = ['UNDER_REVIEW', 'PENDING_HOD', 'PENDING_COE', 'PENDING_DEAN', 'APPROVED', 'RELEASED_FOR_PRINTING'];

/**
 * @param {object} opts
 * @param {string} opts.role     role code that holds the stage (CONTROLLER | DEAN)
 * @param {string} opts.status   status the stage acts on (PENDING_COE | PENDING_DEAN)
 * @param {string} opts.basePath where the router is mounted, for redirects and links
 * @param {string} opts.title    page title
 */
function stageRouter({ role, status, basePath, title }) {
  const stage = papers.STAGES[status];
  // A stage sees papers from the moment they reach it, plus rejected ones.
  const VISIBLE = [...ORDER.slice(ORDER.indexOf(status)), 'REJECTED'];
  const router = express.Router();
  router.use(requireAuth, requireRole(role));

  router.get('/', asyncHandler(async (req, res) => {
    const [pending, released] = await Promise.all([papers.listForStage(status), papers.listReleased()]);
    res.render('approvals/stage-papers', { pending, released, stage, basePath, title });
  }));

  router.get('/:versionId', asyncHandler(async (req, res) => {
    const version = await papers.getVersionDetail(req.params.versionId);
    if (!VISIBLE.includes(version.status)) {
      setFlash(req, 'danger', `This paper has not reached the ${stage.label} yet.`);
      return res.redirect(basePath);
    }
    const comments = await collab.listComments(version.paper_id);
    return res.render('approvals/stage-paper', {
      version, comments, stage, basePath,
      canDecide: version.status === status && Number(version.paper_owner) !== Number(req.session.user.id),
      title: `Set ${version.set_code} v${version.version_no} — ${stage.label} approval`
    });
  }));

  router.post('/:versionId/decision', [
    body('decision').isIn(['APPROVED', 'REJECTED']).withMessage('Choose approve or reject'),
    body('comments').optional({ values: 'falsy' }).trim().isLength({ max: 5000 })
  ], asyncHandler(async (req, res) => {
    if (!validationResult(req).isEmpty()) {
      setFlash(req, 'danger', errorsOf(req)[0]);
      return res.redirect(`${basePath}/${req.params.versionId}`);
    }
    try {
      const version = await papers.decideStage(req.params.versionId, req.session.user,
        req.body.decision, req.body.comments, req.ip);
      const next = papers.STAGES[version.status];
      setFlash(req, 'success', req.body.decision === 'REJECTED'
        ? 'Paper rejected. It is back with the setter, who can start a new version.'
        : next ? `Paper approved and forwarded to the ${next.label}.` : 'Final approval recorded. The paper is released for printing.');
    } catch (e) {
      if (!e.status || e.status >= 500) throw e;
      setFlash(req, 'danger', e.message);
    }
    return res.redirect(`${basePath}/${req.params.versionId}`);
  }));

  router.get('/:versionId/download', asyncHandler(async (req, res) => {
    const version = await papers.getVersionDetail(req.params.versionId);
    if (!VISIBLE.includes(version.status) || version.status === 'REJECTED') {
      throw new ValidationError(`This paper is not available to the ${stage.label}`);
    }
    const { detail, absPath } = await collab.requestDownload(
      req.params.versionId, req.session.user, { password: req.query.password || '' }, req.ip);
    if (!fs.existsSync(absPath)) throw new NotFoundError('The paper PDF could not be generated');
    res.download(absPath, `paper-${detail.set_code}-v${detail.version_no}.pdf`);
  }));

  return router;
}

module.exports = { stageRouter };
