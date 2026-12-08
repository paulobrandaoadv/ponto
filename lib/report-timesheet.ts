import { attendanceDate, attendanceTime, nextAttendanceDate } from './attendance-time';
import { collectWorkShifts, getWorkIntervals, splitWorkSessionByDay, type WorkSessionPunch } from './attendance-worked';

type ReportPunch = WorkSessionPunch & { employeeId: string };
type ReportEmployee = { id: string; name: string };

export function formatTimesheetPdfTitle(employeeName: string | null, from: string, to: string) {
  nextAttendanceDate(from);
  nextAttendanceDate(to);
  if (from > to) throw new Error('Informe um período válido para imprimir o quadro.');
  const period = from.slice(0, 7) === to.slice(0, 7)
    ? `${new Intl.DateTimeFormat('pt-BR', { month: 'long', timeZone: 'UTC' }).format(new Date(`${from}T12:00:00Z`))} ${from.slice(0, 4)}`
    : `${from.split('-').reverse().join('-')} a ${to.split('-').reverse().join('-')}`;
  if (employeeName === null) return `Relatório de ${period}`;
  const name = employeeName.replace(/[\u0000-\u001f<>:"/\\|?*]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
  if (!name) throw new Error('Não foi possível identificar o funcionário para imprimir o quadro.');
  return `${name} - ${period}`;
}

export function formatReportTimesheetPunch(punch: WorkSessionPunch, entryDate: string) {
  const date = attendanceDate(new Date(punch.recordedAt));
  const time = attendanceTime(new Date(punch.recordedAt));
  return `${time}${date !== entryDate ? ` (${date.split('-').reverse().join('/')})` : ''}${punch.status === 'pending' ? ' *' : ''}`;
}

export function buildReportTimesheet(
  employees: ReportEmployee[],
  punches: ReportPunch[],
  from: string,
  to: string,
) {
  const punchesByEmployee = new Map<string, WorkSessionPunch[]>();
  const employeeIds = new Set(employees.map((employee) => employee.id));
  for (const punch of punches) {
    if (!employeeIds.has(punch.employeeId)) {
      throw new Error('Há marcações de um funcionário que não foi carregado. Atualize a página e tente novamente.');
    }
    const employeePunches = punchesByEmployee.get(punch.employeeId) || [];
    employeePunches.push(punch);
    punchesByEmployee.set(punch.employeeId, employeePunches);
  }

  const rows: Array<{
    employee: ReportEmployee;
    date: string;
    entry: WorkSessionPunch;
    breakStarts: WorkSessionPunch[];
    breakEnds: WorkSessionPunch[];
    exit: WorkSessionPunch | undefined;
    periods: Array<{ startAt: string; endAt: string }>;
    workedMinutes: number | null;
    pending: boolean;
  }> = [];
  const anomalies: Array<{ employee: ReportEmployee; punch: WorkSessionPunch }> = [];
  const inPeriod = (date: string) => date >= from && date <= to;

  for (const employee of employees) {
    const result = collectWorkShifts(punchesByEmployee.get(employee.id) || []);
    const shifts = [
      ...result.shifts,
      ...result.incompleteShifts,
      ...(result.current.length ? [result.current] : []),
    ];
    for (const shift of shifts) {
      const date = attendanceDate(new Date(shift[0].recordedAt));
      if (!inPeriod(date)) continue;
      rows.push({
        employee,
        date,
        entry: shift[0],
        breakStarts: shift.filter((punch) => punch.type === 'saida_almoco'),
        breakEnds: shift.filter((punch) => punch.type === 'retorno_almoco'),
        exit: shift.find((punch) => punch.type === 'saida'),
        periods: getWorkIntervals(shift).map(([start, end]) => ({
          startAt: new Date(start).toISOString(),
          endAt: new Date(end).toISOString(),
        })),
        workedMinutes: shift[shift.length - 1]?.type === 'saida'
          ? splitWorkSessionByDay(shift).totalMinutes
          : null,
        pending: shift.some((punch) => punch.status === 'pending'),
      });
    }
    for (const punch of result.anomalies) {
      if (inPeriod(attendanceDate(new Date(punch.recordedAt)))) anomalies.push({ employee, punch });
    }
  }

  rows.sort((a, b) => a.date.localeCompare(b.date) ||
    a.employee.name.localeCompare(b.employee.name) ||
    a.entry.recordedAt.localeCompare(b.entry.recordedAt));
  return { rows, anomalies };
}

export function summarizeTimesheetHours(timesheet: ReturnType<typeof buildReportTimesheet>) {
  const totals = new Map<string, {
    employee: ReportEmployee;
    workedMinutes: number;
    completed: number;
    open: number;
  }>();
  for (const row of timesheet.rows) {
    let total = totals.get(row.employee.id);
    if (!total) {
      total = { employee: row.employee, workedMinutes: 0, completed: 0, open: 0 };
      totals.set(row.employee.id, total);
    }
    if (row.workedMinutes === null) {
      total.open++;
    } else {
      total.workedMinutes += row.workedMinutes;
      total.completed++;
    }
  }
  return Array.from(totals.values()).sort((a, b) => a.employee.name.localeCompare(b.employee.name));
}

export function groupTimesheetsByEmployee(
  employees: ReportEmployee[],
  timesheet: ReturnType<typeof buildReportTimesheet>,
) {
  const groups = new Map(employees.map((employee) => [
    employee.id,
    { employee, timesheet: { rows: [] as typeof timesheet.rows, anomalies: [] as typeof timesheet.anomalies } },
  ]));
  for (const row of timesheet.rows) {
    const group = groups.get(row.employee.id);
    if (!group) throw new Error('Há jornadas de um funcionário que não foi carregado. Atualize a página e tente novamente.');
    group.timesheet.rows.push(row);
  }
  for (const anomaly of timesheet.anomalies) {
    const group = groups.get(anomaly.employee.id);
    if (!group) throw new Error('Há marcações de um funcionário que não foi carregado. Atualize a página e tente novamente.');
    group.timesheet.anomalies.push(anomaly);
  }
  return Array.from(groups.values()).sort((a, b) => a.employee.name.localeCompare(b.employee.name));
}

export function buildTimesheetExportRows(timesheet: ReturnType<typeof buildReportTimesheet>) {
  const headers = ['Funcionário', 'Data', 'Entrada', 'Saída intervalo', 'Retorno', 'Saída definitiva', 'Situação'];
  const rows = timesheet.rows.map((row) => {
    const punches = [row.entry, ...row.breakStarts, ...row.breakEnds, ...(row.exit ? [row.exit] : [])];
    return [
      row.employee.name,
      row.date.split('-').reverse().join('/'),
      formatReportTimesheetPunch(row.entry, row.date),
      row.breakStarts.map((punch) => formatReportTimesheetPunch(punch, row.date)).join(' / '),
      row.breakEnds.map((punch) => formatReportTimesheetPunch(punch, row.date)).join(' / '),
      row.exit ? formatReportTimesheetPunch(row.exit, row.date) : '',
      [
        row.exit ? '' : 'Jornada em aberto',
        punches.some((punch) => punch.status === 'pending') ? '* = Pendente' : 'Marcações confirmadas',
      ].filter(Boolean).join('; '),
    ];
  });
  for (const { employee, punch } of timesheet.anomalies) {
    const date = attendanceDate(new Date(punch.recordedAt));
    const value = formatReportTimesheetPunch(punch, date);
    rows.push([
      employee.name,
      date.split('-').reverse().join('/'),
      punch.type === 'entrada' ? value : '',
      punch.type === 'saida_almoco' ? value : '',
      punch.type === 'retorno_almoco' ? value : '',
      punch.type === 'saida' ? value : '',
      `Inconsistente: ${punch.type} (${punch.status === 'pending' ? 'Pendente' : 'Confirmada'})`,
    ]);
  }
  return [headers, ...rows];
}
