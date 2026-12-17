const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

function load(name, deps = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', `${name}.ts`), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const context = { exports: {}, Intl, Date, Error, require: (key) => {
    if (key in deps) return deps[key];
    throw new Error(`Unexpected dependency: ${key}`);
  } };
  vm.runInNewContext(code, context);
  return context.exports;
}

const time = load('attendance-time');
const worked = load('attendance-worked', { './attendance-time': time });
const overtime = load('attendance-overtime', { './attendance-time': time, './attendance-worked': worked });
const { calculateReportOvertime } = load('report-overtime', {
  './attendance-time': time, './attendance-worked': worked, './attendance-overtime': overtime,
});
const { calculatePaymentCents } = load('report-payment');
const { buildSettlementSnapshot, settlementBalance, pendingSettlementPunches } = load('hour-settlements', {
  './attendance-time': time, './attendance-worked': worked, './attendance-overtime': overtime,
});
const { buildReportTimesheet, buildTimesheetExportRows, formatReportTimesheetPunch, formatTimesheetPdfTitle, groupTimesheetsByEmployee, summarizeTimesheetHours } = load('report-timesheet', {
  './attendance-time': time, './attendance-worked': worked,
});
const employee = (id, modalidade) => ({
  id, name: id, modalidade, shift: '07:00-11:30|13:00-17:30', saturdayUntilNoon: false,
});
const shift = (employeeId, timestamps, status = 'confirmed') =>
  ['entrada', 'saida_almoco', 'retorno_almoco', 'saida'].map((type, i) => ({
    employeeId, type, recordedAt: timestamps[i], status: i === 3 ? status : 'confirmed',
  }));
const plain = (value) => JSON.parse(JSON.stringify(value));

test('settled hours preserve history and calculate balances for smaller periods and overnight shifts', () => {
  const worker = employee('daily', 'diarista');
  const punches = [
    ...shift('daily', ['2026-11-10T11:00:00Z', '2026-11-10T15:00:00Z', '2026-11-10T16:00:00Z', '2026-11-11T05:00:00Z'], 'pending'),
    ...shift('daily', ['2026-11-11T14:00:00Z', '2026-11-11T16:00:00Z', '2026-11-11T17:00:00Z', '2026-11-11T20:00:00Z']),
  ].map((punch, i) => ({ ...punch, id: `punch-${i}` }));
  const snapshot = buildSettlementSnapshot(worker, punches, '2026-11-10', '2026-11-11');
  const settlement = {
    id: 'settlement', employee_id: worker.id, period_start: '2026-11-10', period_end: '2026-11-11',
    snapshot: plain(snapshot), total_minutes: 1320, cancelled_at: null,
  };
  const firstDay = settlementBalance(worker, punches, [settlement], '2026-11-10', '2026-11-10');
  assert.equal(firstDay.total, 1020);
  assert.equal(firstDay.settled, 1020);
  assert.equal(firstDay.pending, 0);
  const reordered = Object.fromEntries(Object.entries(settlement.snapshot).reverse());
  assert.equal(settlementBalance(worker, punches, [{ ...settlement, snapshot: reordered }], '2026-11-10', '2026-11-10').pending, 0);
  const nextDay = settlementBalance(worker, punches, [settlement], '2026-11-11', '2026-11-11');
  assert.equal(nextDay.total, 300);
  assert.equal(nextDay.pending, 0);
  const cancelled = settlementBalance(worker, punches, [{ ...settlement, cancelled_at: '2026-12-01' }], '2026-11-10', '2026-11-10');
  assert.equal(cancelled.pending, 1020);
  assert.equal(calculateReportOvertime([worker], punches, '2026-11-10', '2026-11-10')[0].totalMinutes, 1020);
});

test('changed punches or schedules require review rather than silently zeroing a balance', () => {
  const worker = employee('monthly', 'mensalista');
  const punches = shift('monthly', ['2026-11-10T11:00:00Z', '2026-11-10T15:00:00Z', '2026-11-10T16:00:00Z', '2026-11-10T22:00:00Z'], 'pending')
    .map((punch, i) => ({ ...punch, id: `punch-${i}` }));
  const snapshot = buildSettlementSnapshot(worker, punches, '2026-11-10', '2026-11-10');
  assert.equal(snapshot.shifts[0].minutes, 60);
  const settlement = { id: 'settlement', employee_id: worker.id, period_start: '2026-11-10', period_end: '2026-11-10', snapshot: plain(snapshot), cancelled_at: null };
  const changed = punches.map((punch, i) => i === 3 ? { ...punch, status: 'confirmed' } : punch);
  assert.equal(settlementBalance(worker, changed, [settlement], '2026-11-10', '2026-11-10').pending, null);
  const added = [...punches, { id: 'extra', type: 'entrada', recordedAt: '2026-11-10T23:00:00Z', status: 'pending' }];
  assert.equal(settlementBalance(worker, added, [settlement], '2026-11-10', '2026-11-10').pending, null);
  assert.equal(settlementBalance({ ...worker, shift: '08:00-11:30|13:00-17:30' }, punches, [settlement], '2026-11-10', '2026-11-10').pending, null);
});

test('employee pending hours exclude settled overnight shifts and restore cancelled ones', () => {
  const worker = employee('daily', 'diarista');
  const punches = [
    ...shift('daily', ['2026-11-10T23:00:00Z', '2026-11-11T01:00:00Z', '2026-11-11T02:00:00Z', '2026-11-11T06:00:00Z']),
    ...shift('daily', ['2026-11-11T14:00:00Z', '2026-11-11T16:00:00Z', '2026-11-11T17:00:00Z', '2026-11-11T20:00:00Z']),
  ].map((punch, i) => ({ ...punch, id: `punch-${i}` }));
  const settlement = {
    id: 'settlement', employee_id: worker.id, period_start: '2026-11-10', period_end: '2026-11-10',
    snapshot: plain(buildSettlementSnapshot(worker, punches, '2026-11-10', '2026-11-10')), cancelled_at: null,
  };
  const pending = pendingSettlementPunches(worker, punches, [settlement]);
  assert.equal(worked.calculateWorkedHours(pending).totalMinutes, 300);
  assert.equal(worked.calculateWorkedHours(pendingSettlementPunches(worker, punches, [{ ...settlement, cancelled_at: '2026-12-01' }])).totalMinutes, 660);
  const changed = punches.map((punch, i) => i === 3 ? { ...punch, status: 'pending' } : punch);
  assert.throws(() => pendingSettlementPunches(worker, changed, [settlement]), /precisam de revisão/);
});

test('employee pending overtime excludes settled shifts and retains unacquitted overtime', () => {
  const worker = employee('monthly', 'mensalista');
  const punches = [
    ...shift('monthly', ['2026-11-10T11:00:00Z', '2026-11-10T15:00:00Z', '2026-11-10T16:00:00Z', '2026-11-10T22:00:00Z']),
    ...shift('monthly', ['2026-11-11T11:00:00Z', '2026-11-11T15:00:00Z', '2026-11-11T16:00:00Z', '2026-11-11T22:00:00Z']),
  ].map((punch, i) => ({ ...punch, id: `punch-${i}` }));
  const settlement = {
    id: 'settlement', employee_id: worker.id, period_start: '2026-11-10', period_end: '2026-11-10',
    snapshot: plain(buildSettlementSnapshot(worker, punches, '2026-11-10', '2026-11-10')), cancelled_at: null,
  };
  const result = overtime.calculateMonthlyOvertime(pendingSettlementPunches(worker, punches, [settlement]),
    overtime.parseWorkSchedule(worker.shift), false, '2026-11');
  assert.equal(result.confirmedMinutes + result.pendingMinutes, 60);
  assert.deepEqual(plain(result.days), [{ date: '2026-11-11', minutes: 60 }]);
});

test('payment report uses worked hours for daily workers and overtime for monthly workers', () => {
  const employees = [employee('daily', 'diarista'), employee('monthly', 'mensalista')];
  const times = ['2026-11-10T11:00:00Z', '2026-11-10T15:00:00Z', '2026-11-10T16:00:00Z', '2026-11-10T22:00:00Z'];
  const punches = [...shift('daily', times, 'pending'), ...shift('monthly', times)];
  const totals = calculateReportOvertime(employees, punches, '2026-11-10', '2026-11-10');
  assert.equal(totals[0].totalMinutes, 600);
  assert.equal(totals[0].pendingMinutes, 600);
  assert.equal(calculatePaymentCents(totals[0].totalMinutes, 1500), 15000);
  assert.equal(totals[1].totalMinutes, 60);
  assert.equal(calculatePaymentCents(totals[1].totalMinutes, 1500), 1500);
});

test('reports totals by employee and entry date, including shifts ending after the period', () => {
  const employees = [employee('mensalista', 'mensalista'), employee('diarista', 'diarista')];
  const punches = [
    ...shift('mensalista', ['2026-11-10T09:00:00Z', '2026-11-10T16:00:00Z', '2026-11-10T17:00:00Z', '2026-11-11T12:00:00Z']),
    ...shift('diarista', ['2026-11-10T11:00:00Z', '2026-11-10T16:00:00Z', '2026-11-10T17:00:00Z', '2026-11-11T13:00:00Z'], 'pending'),
    ...shift('diarista', ['2026-11-11T14:00:00Z', '2026-11-11T16:00:00Z', '2026-11-11T17:00:00Z', '2026-11-11T20:00:00Z']),
  ];
  const result = calculateReportOvertime(employees, punches, '2026-11-10', '2026-11-10');
  assert.equal(result[0].totalMinutes, 1020);
  assert.equal(result[0].pendingMinutes, 0);
  assert.equal(result[1].totalMinutes, 1500);
  assert.equal(result[1].pendingMinutes, 1500);
  assert.deepEqual(plain(result[1].days), [
    { date: '2026-11-11', minutes: 540 },
    { date: '2026-11-10', minutes: 960 },
  ]);
  const nextDay = calculateReportOvertime(employees, punches, '2026-11-11', '2026-11-11');
  assert.equal(nextDay[0].totalMinutes, 0);
  assert.equal(nextDay[1].totalMinutes, 300);
});

test('excludes incomplete and rejected shifts and uses the Campo Grande entry date', () => {
  const punches = [
    ...shift('daily', ['2026-11-10T02:00:00Z', '2026-11-10T04:00:00Z', '2026-11-10T05:00:00Z', '2026-11-10T07:00:00Z']),
    ...shift('daily', ['2026-11-10T11:00:00Z', '2026-11-10T16:00:00Z', '2026-11-10T17:00:00Z', '2026-11-10T20:00:00Z'], 'rejected'),
  ];
  const result = calculateReportOvertime([employee('daily', 'diarista')], punches, '2026-11-10', '2026-11-10');
  assert.equal(result[0].totalMinutes, 0);
  assert.equal(result[0].days.length, 0);
  const previous = calculateReportOvertime([employee('daily', 'diarista')], punches, '2026-11-09', '2026-11-09');
  assert.equal(previous[0].totalMinutes, 240);
});

test('reports invalid schedules and unknown employees instead of silently omitting data', () => {
  const invalid = { ...employee('monthly', 'mensalista'), shift: '17:00-11:30|13:00-07:00' };
  assert.throws(() => calculateReportOvertime([invalid], [], '2026-11-01', '2026-11-30'), /monthly:.*inválida/);
  assert.throws(() => calculateReportOvertime([], [
    { employeeId: 'missing', type: 'entrada', recordedAt: '2026-11-10T11:00:00Z', status: 'confirmed' },
  ], '2026-11-01', '2026-11-30'), /funcionário que não foi carregado/);
});

test('timesheet places overnight exits on the entry date even beyond the report period', () => {
  const employees = [employee('night', 'mensalista')];
  const punches = shift('night', [
    '2026-11-11T00:00:00Z', '2026-11-11T03:00:00Z',
    '2026-11-11T04:30:00Z', '2026-11-11T09:00:00Z',
  ], 'pending');
  const result = buildReportTimesheet(employees, punches, '2026-11-10', '2026-11-10');
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].date, '2026-11-10');
  assert.equal(result.rows[0].workedMinutes, 450);
  assert.equal(result.rows[0].periods.length, 2);
  assert.equal(result.rows[0].pending, true);
  assert.equal(time.attendanceDate(new Date(result.rows[0].exit.recordedAt)), '2026-11-11');
  assert.equal(result.rows[0].exit.status, 'pending');
  assert.equal(formatReportTimesheetPunch(result.rows[0].entry, result.rows[0].date), '20:00');
  assert.equal(formatReportTimesheetPunch(result.rows[0].exit, result.rows[0].date), '05:00 (11/11/2026) *');
  assert.deepEqual(plain(buildTimesheetExportRows(result)), [
    ['Funcionário', 'Data', 'Entrada', 'Saída intervalo', 'Retorno', 'Saída definitiva', 'Situação'],
    ['night', '10/11/2026', '20:00', '23:00', '00:30 (11/11/2026)', '05:00 (11/11/2026) *', '* = Pendente'],
  ]);
  assert.equal(buildReportTimesheet(employees, punches, '2026-11-11', '2026-11-11').rows.length, 0);
});

test('timesheet keeps an overnight shift on its entry date and lists a separate next-day shift', () => {
  const employees = [employee('night', 'diarista')];
  const punches = [
    ...shift('night', [
      '2026-11-27T11:00:00Z',
      '2026-11-27T15:30:00Z',
      '2026-11-27T17:00:00Z',
      '2026-11-28T04:50:00Z',
    ], 'pending'),
    { employeeId: 'night', type: 'entrada', recordedAt: '2026-11-28T17:00:00Z', status: 'pending' },
    { employeeId: 'night', type: 'saida', recordedAt: '2026-11-28T21:35:00Z', status: 'pending' },
  ];
  const result = buildReportTimesheet(employees, punches, '2026-11-27', '2026-11-28');

  assert.deepEqual(plain(result.rows.map((row) => [row.date, row.workedMinutes])), [
    ['2026-11-27', 980],
    ['2026-11-28', 275],
  ]);
  assert.equal(time.attendanceDate(new Date(result.rows[0].exit.recordedAt)), '2026-11-28');
  assert.equal(summarizeTimesheetHours(result)[0].workedMinutes, 1255);
});

test('timesheet starts a separate persisted session even if the previous session is incomplete', () => {
  const employees = [employee('night', 'diarista')];
  const punches = [
    { employeeId: 'night', workSessionId: 'previous', type: 'entrada', recordedAt: '2026-11-27T11:00:00Z', status: 'pending' },
    { employeeId: 'night', workSessionId: 'previous', type: 'saida_almoco', recordedAt: '2026-11-27T15:30:00Z', status: 'pending' },
    { employeeId: 'night', workSessionId: 'next', type: 'entrada', recordedAt: '2026-11-28T17:00:00Z', status: 'pending' },
    { employeeId: 'night', workSessionId: 'next', type: 'saida', recordedAt: '2026-11-28T21:35:00Z', status: 'pending' },
  ];
  const result = buildReportTimesheet(employees, punches, '2026-11-27', '2026-11-28');

  assert.deepEqual(plain(result.rows.map((row) => [row.date, row.workedMinutes])), [
    ['2026-11-27', null],
    ['2026-11-28', 275],
  ]);
  assert.equal(result.anomalies.length, 0);
});

test('timesheet preserves multiple breaks, open shifts and flags inconsistent punches', () => {
  const punches = [
    { employeeId: 'a', type: 'entrada', recordedAt: '2026-11-10T11:00:00Z', status: 'confirmed' },
    { employeeId: 'a', type: 'saida_almoco', recordedAt: '2026-11-10T13:00:00Z', status: 'pending' },
    { employeeId: 'a', type: 'retorno_almoco', recordedAt: '2026-11-10T13:30:00Z', status: 'confirmed' },
    { employeeId: 'a', type: 'saida_almoco', recordedAt: '2026-11-10T15:00:00Z', status: 'confirmed' },
    { employeeId: 'a', type: 'retorno_almoco', recordedAt: '2026-11-10T15:30:00Z', status: 'confirmed' },
    { employeeId: 'a', type: 'saida', recordedAt: '2026-11-10T20:00:00Z', status: 'rejected' },
    { employeeId: 'a', type: 'entrada', recordedAt: '2026-11-10T21:00:00Z', status: 'confirmed' },
    { employeeId: 'b', type: 'saida_almoco', recordedAt: '2026-11-10T11:00:00Z', status: 'confirmed' },
  ];
  const result = buildReportTimesheet([employee('a', 'mensalista'), employee('b', 'diarista')], punches, '2026-11-10', '2026-11-10');
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].breakStarts.length, 2);
  assert.equal(result.rows[0].breakEnds.length, 2);
  assert.equal(result.rows[0].breakStarts[0].status, 'pending');
  assert.equal(result.rows[0].exit, undefined);
  assert.equal(result.rows[0].workedMinutes, null);
  assert.equal(result.rows[0].pending, true);
  assert.deepEqual(plain(result.anomalies.map(({ employee, punch }) => [employee.id, punch.type])), [
    ['a', 'entrada'], ['b', 'saida_almoco'],
  ]);
  const exported = plain(buildTimesheetExportRows(result));
  assert.deepEqual(exported[1], ['a', '10/11/2026', '07:00', '09:00 * / 11:00', '09:30 / 11:30', '', 'Jornada em aberto; * = Pendente']);
  assert.deepEqual(exported[2], ['a', '10/11/2026', '17:00', '', '', '', 'Inconsistente: entrada (Confirmada)']);
  assert.deepEqual(exported[3], ['b', '10/11/2026', '', '07:00', '', '', 'Inconsistente: saida_almoco (Confirmada)']);
  assert.throws(() => buildReportTimesheet([], punches, '2026-11-10', '2026-11-10'), /funcionário que não foi carregado/);
});

test('timesheet totals group complete shifts by employee and leave open shifts out', () => {
  const employees = [employee('a', 'diarista'), employee('b', 'mensalista'), employee('c', 'diarista')];
  const punches = [
    ...shift('a', ['2026-11-10T11:00:00Z', '2026-11-10T15:00:00Z', '2026-11-10T16:00:00Z', '2026-11-10T20:00:00Z']),
    { employeeId: 'a', type: 'entrada', recordedAt: '2026-11-10T21:00:00Z', status: 'confirmed' },
    { employeeId: 'a', type: 'saida', recordedAt: '2026-11-10T23:00:00Z', status: 'pending' },
    ...shift('b', ['2026-11-11T00:00:00Z', '2026-11-11T03:00:00Z', '2026-11-11T04:30:00Z', '2026-11-11T09:00:00Z']),
    { employeeId: 'c', type: 'entrada', recordedAt: '2026-11-10T11:00:00Z', status: 'confirmed' },
  ];
  const timesheet = buildReportTimesheet(employees, punches, '2026-11-10', '2026-11-10');
  assert.deepEqual(plain(timesheet.rows.map((row) => [row.employee.id, row.workedMinutes, row.pending])), [
    ['a', 480, false], ['a', 120, true], ['b', 450, false], ['c', null, false],
  ]);
  assert.deepEqual(plain(summarizeTimesheetHours(timesheet).map((total) =>
    [total.employee.id, total.workedMinutes, total.completed, total.open])), [
    ['a', 600, 2, 0], ['b', 450, 1, 0], ['c', 0, 0, 1],
  ]);
});

test('timesheet keeps an unfinished earlier shift and counts the explicitly started new one', () => {
  const punches = [
    { employeeId: 'a', type: 'entrada', recordedAt: '2026-12-01T11:00:00Z', status: 'confirmed' },
    { employeeId: 'a', type: 'saida_almoco', recordedAt: '2026-12-01T15:00:00Z', status: 'confirmed' },
    { employeeId: 'a', type: 'entrada', recordedAt: '2026-12-02T11:00:00Z', status: 'confirmed', startsNewShift: true },
    { employeeId: 'a', type: 'saida', recordedAt: '2026-12-02T21:00:00Z', status: 'confirmed' },
  ];
  const result = buildReportTimesheet([employee('a', 'diarista')], punches, '2026-12-01', '2026-12-02');
  assert.equal(result.rows.length, 2);
  assert.equal(result.rows[0].workedMinutes, null);
  assert.equal(result.rows[1].workedMinutes, 600);
  assert.equal(summarizeTimesheetHours(result)[0].workedMinutes, 600);
  assert.equal(summarizeTimesheetHours(result)[0].open, 1);
});

test('individual timesheets include every employee and keep shifts and anomalies separate by id', () => {
  const employees = [
    { ...employee('b', 'diarista'), name: 'Mesmo nome' },
    { ...employee('a', 'mensalista'), name: 'Mesmo nome' },
    { ...employee('empty', 'diarista'), name: 'Sem marcações' },
  ];
  const punches = [
    ...shift('a', ['2026-11-10T11:00:00Z', '2026-11-10T15:00:00Z', '2026-11-10T16:00:00Z', '2026-11-10T20:00:00Z'], 'pending'),
    { employeeId: 'b', type: 'saida', recordedAt: '2026-11-10T11:00:00Z', status: 'confirmed' },
    { employeeId: 'b', type: 'entrada', recordedAt: '2026-11-11T11:00:00Z', status: 'confirmed' },
  ];
  const timesheet = buildReportTimesheet(employees, punches, '2026-11-10', '2026-11-11');
  const groups = groupTimesheetsByEmployee(employees, timesheet);
  const byId = Object.fromEntries(groups.map((group) => [group.employee.id, group.timesheet]));
  assert.equal(groups.length, 3);
  assert.equal(byId.a.rows.length, 1);
  assert.equal(byId.a.rows[0].pending, true);
  assert.equal(summarizeTimesheetHours(byId.a)[0].workedMinutes, 480);
  assert.equal(byId.a.anomalies.length, 0);
  assert.equal(byId.b.rows[0].workedMinutes, null);
  assert.equal(byId.b.anomalies.length, 1);
  assert.equal(byId.empty.rows.length, 0);
  assert.equal(byId.empty.anomalies.length, 0);
  assert.throws(() => groupTimesheetsByEmployee([], timesheet), /funcionário que não foi carregado/);
});

test('timesheet PDF title identifies the employee or group and the selected period', () => {
  assert.equal(formatTimesheetPdfTitle('Fernanda marques', '2026-11-01', '2026-11-30'), 'Fernanda marques - novembro 2026');
  assert.equal(formatTimesheetPdfTitle(null, '2026-12-01', '2026-12-31'), 'Relatório de dezembro 2026');
  assert.equal(formatTimesheetPdfTitle('João / Silva:*', '2026-11-15', '2027-01-02'), 'João Silva - 15-11-2026 a 02-01-2027');
  assert.equal(formatTimesheetPdfTitle(null, '2026-11-15', '2027-01-02'), 'Relatório de 15-11-2026 a 02-01-2027');
  assert.throws(() => formatTimesheetPdfTitle('A', '2026-02-30', '2026-03-01'), /data válida/);
  assert.throws(() => formatTimesheetPdfTitle('A', '2026-12-01', '2026-11-30'), /período válido/);
});
