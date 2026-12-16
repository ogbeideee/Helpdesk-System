import assert from 'node:assert/strict';
import { INTAKE_STATES, intakeItemView } from './src/intakeReviewView.js';
assert(INTAKE_STATES.some(([state]) => state === 'suppressed'));
assert.equal(intakeItemView({ state: 'pending', createdAt: 0 }).canApprove, true);
assert.equal(intakeItemView({ state: 'dismissed', createdAt: 0 }).canDismiss, false);
assert.equal(intakeItemView({ state: 'approved', ticketId: 4, createdAt: 0 }).ticketLink, '#/tickets/4');
assert.equal(intakeItemView({ state: 'pending', createdAt: 0, reasonCode: 'unclear_intent' }).reason, 'unclear intent');
console.log('Intake review view checks passed');
