const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'incomplete-shift-alerts.ts'), 'utf8');
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const context = { exports: {} };
vm.runInNewContext(code, context);
const { isUnclosedShiftFollowedByNewShift } = context.exports;

const candidate = {
  alertType: 'unfinished_shift',
  sessionStatus: 'needs_review',
  endedAt: null,
  newShiftStartedAt: '2026-12-08T11:00:00.000Z',
};

test('shows an unclosed shift only when a later shift was started', () => {
  assert.equal(isUnclosedShiftFollowedByNewShift(candidate), true);
  assert.equal(isUnclosedShiftFollowedByNewShift({ ...candidate, alertType: 'open_too_long' }), false);
  assert.equal(isUnclosedShiftFollowedByNewShift({ ...candidate, sessionStatus: 'open' }), false);
  assert.equal(isUnclosedShiftFollowedByNewShift({ ...candidate, endedAt: '2026-12-08T17:00:00.000Z' }), false);
  assert.equal(isUnclosedShiftFollowedByNewShift({ ...candidate, newShiftStartedAt: null }), false);
});
