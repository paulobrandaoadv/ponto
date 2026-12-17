import { calculateMonthlyOvertime, parseWorkSchedule } from './attendance-overtime';
import { attendanceDate } from './attendance-time';
import { calculateWorkedHours, collectWorkShifts, type WorkSessionPunch } from './attendance-worked';

export type SettlementEmployee = {
  id: string;
  modalidade: 'mensalista' | 'diarista';
  shift: string;
  saturdayUntilNoon: boolean;
};

export type SettlementPunch = WorkSessionPunch & { id: string };

export type SettlementSnapshot = {
  modality: SettlementEmployee['modalidade'];
  schedule: string;
  saturdayUntilNoon: boolean;
  punches: Array<{ id: string; type: string; recordedAt: string; status: string; startsNewShift: boolean; workSessionId: string | null }>;
  shifts: Array<{ entryId: string; date: string; minutes: number }>;
};

export type HourSettlement = {
  id: string;
  employee_id: string;
  period_start: string;
  period_end: string;
  total_minutes: number;
  snapshot: SettlementSnapshot;
  created_at: string;
  cancelled_at: string | null;
  cancellation_reason: string | null;
};

export function buildSettlementSnapshot(
  employee: SettlementEmployee,
  punches: SettlementPunch[],
  from: string,
  to: string,
): SettlementSnapshot {
  const shifts = collectWorkShifts(punches).shifts.filter((shift) => {
    const date = attendanceDate(new Date(shift[0].recordedAt));
    return date >= from && date <= to;
  });
  const shiftIds = new Set(shifts.flat().map((punch) => punch.id));
  const relevantPunches = punches.filter((punch) => {
    const date = attendanceDate(new Date(punch.recordedAt));
    return (date >= from && date <= to) || shiftIds.has(punch.id);
  });
  return {
    modality: employee.modalidade,
    schedule: employee.shift,
    saturdayUntilNoon: employee.saturdayUntilNoon,
    punches: relevantPunches.map((punch) => ({
      id: punch.id, type: punch.type, recordedAt: punch.recordedAt, status: punch.status,
      startsNewShift: Boolean(punch.startsNewShift), workSessionId: punch.workSessionId || null,
    })).sort((a, b) => a.recordedAt.localeCompare(b.recordedAt) || a.id.localeCompare(b.id)),
    shifts: shifts.map((shift) => {
      const minutes = employee.modalidade === 'diarista'
        ? calculateWorkedHours(shift).totalMinutes
        : (() => {
          const result = calculateMonthlyOvertime(shift, parseWorkSchedule(employee.shift), employee.saturdayUntilNoon);
          return result.confirmedMinutes + result.pendingMinutes;
        })();
      const entryId = shift[0].id;
      if (!entryId) throw new Error('Uma jornada não possui identificador. Consulte o período novamente.');
      return { entryId, date: attendanceDate(new Date(shift[0].recordedAt)), minutes };
    }).sort((a, b) => a.date.localeCompare(b.date) || a.entryId.localeCompare(b.entryId)),
  };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function settlementBalance(
  employee: SettlementEmployee,
  punches: SettlementPunch[],
  settlements: HourSettlement[],
  from: string,
  to: string,
) {
  const current = buildSettlementSnapshot(employee, punches, from, to);
  const total = current.shifts.reduce((sum, shift) => sum + shift.minutes, 0);
  let settled = 0;
  const divergent: HourSettlement[] = [];
  for (const settlement of settlements) {
    if (settlement.cancelled_at || settlement.period_start > to || settlement.period_end < from) continue;
    const actual = buildSettlementSnapshot(employee, punches, settlement.period_start, settlement.period_end);
    if (canonicalJson(actual) !== canonicalJson(settlement.snapshot)) {
      divergent.push(settlement);
      continue;
    }
    settled += settlement.snapshot.shifts
      .filter((shift) => shift.date >= from && shift.date <= to)
      .reduce((sum, shift) => sum + shift.minutes, 0);
  }
  if (divergent.length || settled > total) return { total, settled: null, pending: null, divergent };
  return { total, settled, pending: total - settled, divergent };
}

export function pendingSettlementPunches(
  employee: SettlementEmployee,
  punches: SettlementPunch[],
  settlements: HourSettlement[],
): SettlementPunch[] {
  const balance = settlementBalance(employee, punches, settlements, '0001-01-01', '9999-12-31');
  if (balance.pending === null) {
    throw new Error('Há acertos que precisam de revisão. Solicite a revisão ao administrador.');
  }
  const settledEntries = new Set(settlements.filter((item) => !item.cancelled_at)
    .flatMap((item) => item.snapshot.shifts.map((shift) => shift.entryId)));
  const pendingPunches = new Set(collectWorkShifts(punches).shifts
    .filter((shift) => shift[0].id && !settledEntries.has(shift[0].id))
    .flatMap((shift) => shift.map((punch) => punch.id)));
  return punches.filter((punch) => pendingPunches.has(punch.id));
}
