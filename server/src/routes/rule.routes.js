/**
 * Visual Rule Routes
 *
 * Defines REST endpoints for visual rule CRUD and lifecycle operations:
 * - POST   /api/rules              Create a visual rule
 * - GET    /api/rules              Retrieve all visual rules
 * - GET    /api/rules/:graphId     Retrieve single visual rule by graphId
 * - PUT    /api/rules/:graphId     Update visual rule definition
 * - PATCH  /api/rules/:graphId/activate    Activate rule and subscribe to stream
 * - PATCH  /api/rules/:graphId/deactivate  Deactivate rule and detach from stream
 * - DELETE /api/rules/:graphId     Delete visual rule and clean up subscription
 *
 * @module routes/rule.routes
 */

const express = require('express');
const router = express.Router();
const {
  createRule,
  getAllRules,
  getRuleByGraphId,
  updateRule,
  activateRuleHandler,
  deactivateRuleHandler,
  deleteRule
} = require('../controllers/rule.controller');
const { requireRoles } = require('../middleware/security');

router.post('/', requireRoles('admin', 'operator'), createRule);
router.get('/', requireRoles('admin', 'operator', 'viewer'), getAllRules);
router.get('/:graphId', requireRoles('admin', 'operator', 'viewer'), getRuleByGraphId);
router.put('/:graphId', requireRoles('admin', 'operator'), updateRule);
router.patch('/:graphId/activate', requireRoles('admin', 'operator'), activateRuleHandler);
router.patch('/:graphId/deactivate', requireRoles('admin', 'operator'), deactivateRuleHandler);
router.delete('/:graphId', requireRoles('admin'), deleteRule);

module.exports = router;
