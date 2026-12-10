const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'bulk-attendance-review.ts'), 'utf8');
const context = { exports: {}, Error };
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, context);
const { confirmAttendanceRecords, filterAttendanceForReview, selectedAttendanceRecords } = context.exports;

test('filters pending records by selected date and employee', () => {
  const records = [
    { id: 'a', employeeId: 'ana', date: '2026-12-03' },
    { id: 'b', employeeId: 'ana', date: '2026-12-04' },
    { id: 'c', employeeId: 'bruna', date: '2026-12-03' },
  ];
  assert.deepEqual(
    filterAttendanceForReview(records, 'ana', '2026-12-03', '2026-12').map((record) => record.id),
    ['a'],
  );
  assert.deepEqual(
    filterAttendanceForReview(records, '', '2026-12-03', '2026-12').map((record) => record.id),
    ['a', 'c'],
  );
  assert.deepEqual(
    filterAttendanceForReview(records, '', '', '2026-12').map((record) => record.id),
    ['a', 'b', 'c'],
  );
});

test('limits review and bulk confirmation to the selected month, including year boundaries', () => {
  const records = [
    { id: 'old', employeeId: 'ana', date: '2025-12-31' },
    { id: 'december', employeeId: 'ana', date: '2026-12-31' },
    { id: 'january', employeeId: 'ana', date: '2027-01-01' },
  ];
  const december = filterAttendanceForReview(records, '', '', '2026-12');
  assert.deepEqual(december.map((record) => record.id), ['december']);
  assert.deepEqual(selectedAttendanceRecords(december, new Set(['december', 'old', 'january'])).map((record) => record.id), ['december']);
  assert.deepEqual(filterAttendanceForReview(records, '', '', '2025-12').map((record) => record.id), ['old']);
  assert.deepEqual(filterAttendanceForReview(records, '', '2027-01-01', '2027-01').map((record) => record.id), ['january']);
  assert.equal(filterAttendanceForReview(records, '', '2027-01-01', '2026-12').length, 0);
});

test('only visible selected records are sent for confirmation', async () => {
  const visible = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const selected = selectedAttendanceRecords(visible, new Set(['a', 'c', 'hidden']));
  const calls = [];
  await confirmAttendanceRecords(Array.from(selected, (entry) => entry.id), async (id) => {
    calls.push(id);
    return { error: null };
  });
  assert.deepEqual(calls, ['a', 'c']);
  assert.equal(selectedAttendanceRecords(visible, new Set()).length, 0);
});

test('confirms all selected records sequentially', async () => {
  const calls = [];
  const result = await confirmAttendanceRecords(['a', 'b'], async (id) => {
    calls.push(id);
    return { error: null };
  });
  assert.deepEqual(calls, ['a', 'b']);
  assert.deepEqual(Array.from(result.confirmedIds), ['a', 'b']);
  assert.equal(result.error, null);
});

test('stops after a review error and reports only confirmed records', async () => {
  const calls = [];
  const result = await confirmAttendanceRecords(['a', 'b', 'c'], async (id) => {
    calls.push(id);
    return { error: id === 'b' ? { message: 'Já revisada' } : null };
  });
  assert.deepEqual(calls, ['a', 'b']);
  assert.deepEqual(Array.from(result.confirmedIds), ['a']);
  assert.equal(result.error, 'Já revisada');
});

test('stops on an unexpected connection error without claiming that record was confirmed', async () => {
  const calls = [];
  const result = await confirmAttendanceRecords(['a', 'b'], async (id) => {
    calls.push(id);
    throw new Error('Conexão interrompida');
  });
  assert.deepEqual(calls, ['a']);
  assert.deepEqual(Array.from(result.confirmedIds), []);
  assert.equal(result.error, 'Conexão interrompida');
});
