'use client';

import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Image from 'next/image';
import { useRouter } from 'next/navigation';
import FaceCamera from '@/components/FaceCamera';
import NetworkStatusBanner from '@/components/NetworkStatusBanner';
import PasswordInput from '@/components/PasswordInput';
import EmployeeReceipts from '@/components/EmployeeReceipts';
import EmployeeHourlyEstimate from '@/components/EmployeeHourlyEstimate';
import HourSettlements from '@/components/HourSettlements';
import {
  calculateMonthlyOvertime,
  DEFAULT_WORK_SCHEDULE,
  formatOvertimeMinutes,
  isValidWorkSchedule,
  parseWorkSchedule,
  shouldStartNewDayShift,
  serializeWorkSchedule,
  type OvertimePunch,
  type WorkSchedule,
} from '@/lib/attendance-overtime';
import {
  ATTENDANCE_TIME_ZONE,
  attendanceDate as localDate,
  attendanceTime as localTime,
  attendanceDateTimeToIso,
  nextAttendanceDate,
} from '@/lib/attendance-time';
import { supabase } from '@/lib/supabase';
import { cpfDigits, cpfSearchPattern, displayCpf, formatCpfInput, sameCpf } from '@/lib/cpf';
import { calculateWorkedHours, filterWorkedDays, getEmployeePunchEvent, getWorkIntervals } from '@/lib/attendance-worked';
import { dashboardPeople } from '@/lib/dashboard-people';
import { calculateReportOvertime } from '@/lib/report-overtime';
import { buildReportTimesheet, buildTimesheetExportRows, formatReportTimesheetPunch, formatTimesheetPdfTitle, groupTimesheetsByEmployee, summarizeTimesheetHours } from '@/lib/report-timesheet';
import { isUnclosedShiftFollowedByNewShift } from '@/lib/incomplete-shift-alerts';
import { calculateAdvanceSimulation, calculatePaymentCents, parseHourlyRateCents } from '@/lib/report-payment';
import { fetchEmployeeReceipts, receiptDate, receiptMoney, type EmployeeReceipt } from '@/lib/employee-receipts';
import { hasOpenSessionAfterExit } from '@/lib/face-attendance';
import { requestAttendanceLocation, type LocationSnapshot } from '@/lib/attendance-location';
import { confirmAttendanceRecords, filterAttendanceForReview, selectedAttendanceRecords } from '@/lib/bulk-attendance-review';
import { pendingSettlementPunches, type HourSettlement, type SettlementPunch } from '@/lib/hour-settlements';

type EmployeePendingHoursData = {
  employee: { id: string; modalidade: 'diarista' | 'mensalista'; shift: string | null; saturdayUntilNoon: boolean | null };
  punches: SettlementPunch[];
  settlements: HourSettlement[];
};

type Employee = {
  id: string;
  registrationCode: string;
  name: string;
  cpf: string;
  hasLogin: boolean;
  department: string;
  role: string;
  shift: string;
  saturdayUntilNoon: boolean;
  modalidade: 'mensalista' | 'diarista';
  modalidadeCadastrada: boolean;
  status: string;
};

type Administrator = { id: string; nome: string; email: string; status: string };

type AttendanceEntry = {
  id: string;
  employeeId: string;
  employeeName: string;
  type: 'entrada' | 'saida_almoco' | 'retorno_almoco' | 'saida';
  date: string;
  time: string;
  location: string;
  notes: string;
  status: string;
  latitude: number | null;
  longitude: number | null;
  accuracy: number | null;
};

type AttendanceAlert = {
  id: string;
  employeeId: string;
  employeeName: string;
  workSessionId: string | null;
  attendanceRecordId: string | null;
  alertType: string;
  severity: string;
  description: string;
  status: 'pending' | 'viewed' | 'in_review' | 'resolved';
  resolutionNotes: string;
  createdAt: string;
  sessionStatus: string | null;
  startedAt: string | null;
  endedAt: string | null;
  newShiftStartedAt: string | null;
  workedMinutes: number | null;
  breakMinutes: number | null;
};

type SessionProcessingError = {
  id: string;
  employeeName: string;
  eventType: string;
  recordedAt: string;
  error: string;
};

const displayEventType = (type: AttendanceEntry['type']) => ({
  entrada: 'Entrada',
  saida_almoco: 'Saída almoço',
  retorno_almoco: 'Retorno almoço',
  saida: 'Saída',
}[type]);

const displayPunchType = (type: string) => {
  switch (type) {
    case 'entrada': return 'Entrada';
    case 'saida_almoco': return 'Saída almoço';
    case 'retorno_almoco': return 'Retorno almoço';
    case 'saida': return 'Saída';
    default: return type;
  }
};

function TimesheetContent({ timesheet, from, to, employeeName }: {
  timesheet: ReturnType<typeof buildReportTimesheet>;
  from: string;
  to: string;
  employeeName?: string;
}) {
  const totals = summarizeTimesheetHours(timesheet);
  return (
    <>
      <h3>Quadro de marcações por jornada</h3>
      {employeeName ? <p><strong>Funcionário: {employeeName}</strong></p> : null}
      <p className="timesheet-print-period">
        Período: {from.split('-').reverse().join('/')} a {to.split('-').reverse().join('/')}
      </p>
      <p className="subtle">
        Cada linha pertence à data da entrada. Horários de outros dias incluem a data real;
        vários intervalos aparecem na mesma célula. * indica marcação pendente.
        Marcações rejeitadas não entram no quadro; consulte o extrato detalhado para vê-las.
      </p>
      <p className="subtle">
        As horas descontam os intervalos e incluem jornadas com marcações pendentes.
        Jornadas em aberto não entram nos totais. Jornadas iniciadas no período são somadas integralmente,
        mesmo quando terminam depois da data final.
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr><th>Funcionário</th><th>Data</th><th>Entrada</th><th>Saída intervalo</th><th>Retorno</th><th>Saída definitiva</th><th>Horas trabalhadas</th></tr>
          </thead>
          <tbody>
            {timesheet.rows.map((row, index) => (
              <tr key={`${row.employee.id}-${row.entry.id || index}`}>
                <td>{row.employee.name}</td>
                <td>{row.date.split('-').reverse().join('/')}</td>
                <td>{formatReportTimesheetPunch(row.entry, row.date)}</td>
                <td>{row.breakStarts.length ? row.breakStarts.map((punch, i) => <div key={punch.id || i}>{formatReportTimesheetPunch(punch, row.date)}</div>) : '—'}</td>
                <td>{row.breakEnds.length ? row.breakEnds.map((punch, i) => <div key={punch.id || i}>{formatReportTimesheetPunch(punch, row.date)}</div>) : '—'}</td>
                <td>{row.exit ? formatReportTimesheetPunch(row.exit, row.date) : '—'}</td>
                <td>{row.workedMinutes === null ? 'Em aberto' : `${formatOvertimeMinutes(row.workedMinutes)}${row.pending ? ' *' : ''}`}</td>
              </tr>
            ))}
            {timesheet.rows.length === 0 ? (
              <tr><td colSpan={7} className="empty">Nenhuma jornada encontrada pela data de entrada no período.</td></tr>
            ) : null}
          </tbody>
        </table>
      </div>
      {totals.length ? (
        <div className="timesheet-totals">
          <h4>Total de horas no período por funcionário</h4>
          <ul>
            {totals.map((total) => (
              <li key={total.employee.id}>
                <strong>{total.employee.name}:</strong>{' '}
                {total.completed ? formatOvertimeMinutes(total.workedMinutes) : 'Nenhuma jornada encerrada'}
                {total.open ? ` (${total.open} jornada(s) em aberto não incluída(s))` : ''}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {timesheet.anomalies.length ? (
        <div className="employee-overtime-error" role="alert">
          <p>As seguintes marcações não formam uma sequência válida e precisam de revisão:</p>
          <ul>
            {timesheet.anomalies.map(({ employee, punch }, index) => (
              <li key={`${employee.id}-${punch.id || index}`}>
                {employee.name} — {displayPunchType(punch.type)} em {localDate(new Date(punch.recordedAt)).split('-').reverse().join('/')} {localTime(new Date(punch.recordedAt))}{punch.status === 'pending' ? ' (pendente)' : ''}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}

const displayAlertType = (type: string) => ({
  prolonged_work: 'Jornada prolongada',
  exceptional_work: 'Jornada excepcional',
  open_too_long: 'Jornada aberta',
  short_break: 'Intervalo menor que o cadastrado',
  outside_schedule: 'Fora do horário cadastrado',
  inconsistent_sequence: 'Sequência inconsistente',
  unfinished_shift: 'Jornada anterior incompleta',
  rejected_punch: 'Marcação rejeitada',
}[type] || type);

const displayAlertStatus = (status: AttendanceAlert['status']) => ({
  pending: 'Pendente',
  viewed: 'Visualizado',
  in_review: 'Em análise',
  resolved: 'Resolvido',
}[status]);

const clearManualAttendanceInputs = (form: HTMLFormElement) => {
  const type = form.elements.namedItem('type');
  if (type instanceof HTMLSelectElement) type.value = 'entrada';
  const time = form.elements.namedItem('time');
  if (time instanceof HTMLInputElement) time.value = localTime(new Date());
  const location = form.elements.namedItem('location');
  if (location instanceof HTMLInputElement) location.value = '';
  const notes = form.elements.namedItem('notes');
  if (notes instanceof HTMLTextAreaElement) notes.value = '';
};

const normalizeShift = (shift: string | null) =>
  shift?.toLowerCase() === 'flex' || shift?.toLowerCase() === 'flexível'
    ? 'Flexível'
    : shift || serializeWorkSchedule(DEFAULT_WORK_SCHEDULE);

const displayShift = (shift: string) => {
  const schedule = parseWorkSchedule(shift);
  return schedule
    ? `${schedule.start}–${schedule.lunchStart} / ${schedule.lunchEnd}–${schedule.end}`
    : shift;
};

const normalizeEmployeeStatus = (status: string) => {
  const normalized = status.toLowerCase();
  if (normalized === 'ativo') return 'Ativo';
  if (normalized === 'férias' || normalized === 'ferias') return 'Férias';
  if (normalized === 'licença' || normalized === 'licenca') return 'Licença';
  if (normalized === 'inativo') return 'Arquivado';
  return status;
};

const csvField = (value: string) => {
  const safeValue = /^[\s]*[=+\-@]/.test(value) ? `'${value}` : value;
  return `"${safeValue.replace(/"/g, '""')}"`;
};

export default function DashboardPage() {
  const router = useRouter();
  const employeePunchInFlight = useRef(false);
  const bulkReviewInFlight = useRef(false);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [attendance, setAttendance] = useState<AttendanceEntry[]>([]);
  const [monthlyOvertimePunches, setMonthlyOvertimePunches] = useState<OvertimePunch[]>([]);
  const [overtimeLoadError, setOvertimeLoadError] = useState('');
  const [employeeHoursData, setEmployeeHoursData] = useState<EmployeePendingHoursData | null>(null);
  const [employeeHoursError, setEmployeeHoursError] = useState('');
  const [employeeHoursVersion, setEmployeeHoursVersion] = useState(0);
  const [employeeSessionConflict, setEmployeeSessionConflict] = useState(false);
  const [workedFrom, setWorkedFrom] = useState('');
  const [workedTo, setWorkedTo] = useState('');
  const [workedPeriod, setWorkedPeriod] = useState<{ from: string; to: string } | null>(null);
  const [workedPeriodError, setWorkedPeriodError] = useState('');
  const [employeeHourlyRate, setEmployeeHourlyRate] = useState('');
  const [selectedOvertimeMonth, setSelectedOvertimeMonth] = useState(() => localDate(new Date()).slice(0, 7));
  const [activeView, setActiveView] = useState<'dashboard' | 'point' | 'employees' | 'administrators' | 'approvals' | 'reports' | 'alerts' | 'receipts'>('dashboard');
  const [userEmail, setUserEmail] = useState('');
  const [userRole, setUserRole] = useState('');
  const [companyId, setCompanyId] = useState('');
  const [faceEnrolledEmployeeIds, setFaceEnrolledEmployeeIds] = useState<Set<string>>(new Set());
  const [faceEnrollmentEmployeeId, setFaceEnrollmentEmployeeId] = useState('');
  const [faceEnrollmentError, setFaceEnrollmentError] = useState('');
  const [faceEnrollmentResult, setFaceEnrollmentResult] = useState<{ message: string; warning?: string } | null>(null);
  const [faceCameraUnavailable, setFaceCameraUnavailable] = useState(false);
  const faceEnrollmentErrorRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const employeeFeedbackRef = useRef<HTMLDivElement>(null);
  const [todayLoadError, setTodayLoadError] = useState('');
  const [peopleDialog, setPeopleDialog] = useState<'collaborators' | 'present' | 'late' | 'missing' | null>(null);
  const peopleDialogRef = useRef<HTMLDialogElement>(null);
  const [editingEmployee, setEditingEmployee] = useState<Employee | null>(null);
  const [linkingEmployeeId, setLinkingEmployeeId] = useState('');
  const [resettingPasswordEmployeeId, setResettingPasswordEmployeeId] = useState('');
  const employeeFormPanelRef = useRef<HTMLDivElement>(null);
  const employeeActionFormRef = useRef<HTMLFormElement>(null);
  const [administrators, setAdministrators] = useState<Administrator[]>([]);
  const [administratorsError, setAdministratorsError] = useState('');
  const [administratorsLoading, setAdministratorsLoading] = useState(false);
  const [administratorAction, setAdministratorAction] = useState<{ id: string; action: 'name' | 'password' } | null>(null);
  const administratorActionFormRef = useRef<HTMLFormElement>(null);
  const [reportFrom, setReportFrom] = useState(() => {
    return `${localDate(new Date()).slice(0, 7)}-01`;
  });
  const [reportTo, setReportTo] = useState(() => localDate(new Date()));
  const [reportEmployeeId, setReportEmployeeId] = useState('');
  const timesheetOriginalTitleRef = useRef<string | null>(null);
  const [reportHourlyRate, setReportHourlyRate] = useState('');
  const [reportExportType, setReportExportType] = useState<'completa' | 'dia'>('completa');
  const [reportEntries, setReportEntries] = useState<AttendanceEntry[]>([]);
  const [reviewEmployeeId, setReviewEmployeeId] = useState('');
  const [reviewDate, setReviewDate] = useState('');
  const [reviewMonth, setReviewMonth] = useState(() => localDate(new Date()).slice(0, 7));
  const [manualAttendanceEmployeeId, setManualAttendanceEmployeeId] = useState('');
  const [manualAttendanceDate, setManualAttendanceDate] = useState(() => localDate(new Date()));
  const [selectedReviewIds, setSelectedReviewIds] = useState<Set<string>>(new Set());
  const [bulkReviewNeedsReload, setBulkReviewNeedsReload] = useState(false);
  const [employeePunchEvent, setEmployeePunchEvent] = useState<AttendanceEntry['type']>('entrada');
  const [employeeStartsNewShift, setEmployeeStartsNewShift] = useState(false);
  const [employeeOpenSessionIsNewDay, setEmployeeOpenSessionIsNewDay] = useState(false);
  const [employeeOpenSessionId, setEmployeeOpenSessionId] = useState<string | null>(null);
  const [employeeOpenSessionStartedAt, setEmployeeOpenSessionStartedAt] = useState<string | null>(null);
  const [employeeLastPunchType, setEmployeeLastPunchType] = useState<string | null>(null);
  const [attendanceAlerts, setAttendanceAlerts] = useState<AttendanceAlert[]>([]);
  const [sessionProcessingErrors, setSessionProcessingErrors] = useState<SessionProcessingError[]>([]);
  const [alertsLoadError, setAlertsLoadError] = useState('');
  const [autoResolveAlerts, setAutoResolveAlerts] = useState<boolean | null>(null);
  const [autoResolveAlertsError, setAutoResolveAlertsError] = useState('');
  const [alertEmployeeFilter, setAlertEmployeeFilter] = useState('');
  const [alertStatusFilter, setAlertStatusFilter] = useState('');
  const [alertFrom, setAlertFrom] = useState('');
  const [alertTo, setAlertTo] = useState('');
  const [alertNotes, setAlertNotes] = useState<Record<string, string>>({});
  const [reportOvertime, setReportOvertime] = useState<ReturnType<typeof calculateReportOvertime>>([]);
  const [reportTimesheet, setReportTimesheet] = useState<ReturnType<typeof buildReportTimesheet> | null>(null);
  const [reportLoading, setReportLoading] = useState(false);
  const [reportLoaded, setReportLoaded] = useState(false);
  const [reportReceipts, setReportReceipts] = useState<EmployeeReceipt[]>([]);
  const pendingAttendance = useMemo(
    () => attendance.filter((entry) => entry.status === 'pending'),
    [attendance],
  );
  const filteredPendingAttendance = useMemo(
    () => filterAttendanceForReview(pendingAttendance, reviewEmployeeId, reviewDate, reviewMonth || localDate(new Date()).slice(0, 7)),
    [pendingAttendance, reviewDate, reviewEmployeeId, reviewMonth],
  );
  const selectedPendingAttendance = useMemo(
    () => selectedAttendanceRecords(filteredPendingAttendance, selectedReviewIds),
    [filteredPendingAttendance, selectedReviewIds],
  );
  const clearTimesheetPrint = useCallback(() => {
    document.body.classList.remove('print-timesheet', 'print-timesheet-all');
    if (timesheetOriginalTitleRef.current !== null) {
      document.title = timesheetOriginalTitleRef.current;
      timesheetOriginalTitleRef.current = null;
    }
  }, []);
  useEffect(() => {
    window.addEventListener('afterprint', clearTimesheetPrint);
    return () => {
      window.removeEventListener('afterprint', clearTimesheetPrint);
      clearTimesheetPrint();
    };
  }, [clearTimesheetPrint]);
  const isManager = userRole === 'admin' || userRole === 'gestor';
  const isAdmin = userRole === 'admin';
  const isEmployee = userRole === 'funcionario';
  const employeeId = isEmployee ? employees[0]?.id : undefined;
  useEffect(() => {
    if (!employeeId || !supabase) return;
    const client = supabase;
    let active = true;
    let inFlight = false;
    setEmployeeHoursData(null);
    setEmployeeHoursError('');
    const refresh = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const { data, error } = await client.rpc('employee_pending_hours_data');
        if (error) throw new Error(error.message);
        const result = data as EmployeePendingHoursData | null;
        if (!result || result.employee?.id !== employeeId ||
          !Array.isArray(result.punches) || !Array.isArray(result.settlements)) {
          throw new Error('Os dados recebidos são inválidos.');
        }
        if (active) {
          setEmployeeHoursData(result);
          setEmployeeHoursError('');
        }
      } catch (failure) {
        if (active) {
          setEmployeeHoursData(null);
          setEmployeeHoursError(`Não foi possível consultar as horas pendentes: ${failure instanceof Error ? failure.message : 'erro de conexão'}`);
        }
      } finally {
        inFlight = false;
      }
    };
    void refresh();
    const interval = window.setInterval(() => void refresh(), 30000);
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, [employeeId, employeeHoursVersion]);
  const paymentReportEmployee = isAdmin && reportLoaded
    ? employees.find((employee) => employee.id === reportEmployeeId) || null
    : null;
  const paymentReportTotals = paymentReportEmployee
    ? reportOvertime.find((item) => item.employee.id === paymentReportEmployee.id) || null
    : null;
  const paymentReportRateCents = parseHourlyRateCents(reportHourlyRate);
  const paymentReportAmountCents = paymentReportTotals && paymentReportRateCents !== null
    ? calculatePaymentCents(paymentReportTotals.totalMinutes, paymentReportRateCents)
    : null;
  const paymentReportRows = paymentReportEmployee && reportTimesheet
    ? reportTimesheet.rows.filter((row) => row.employee.id === paymentReportEmployee.id)
    : [];
  const paymentReportAnomalies = paymentReportEmployee && reportTimesheet
    ? reportTimesheet.anomalies.filter((item) => item.employee.id === paymentReportEmployee.id)
    : [];
  const employeeTimesheets = useMemo(
    () => reportLoaded && reportTimesheet && !reportEmployeeId ? groupTimesheetsByEmployee(employees, reportTimesheet) : [],
    [employees, reportEmployeeId, reportLoaded, reportTimesheet],
  );

  useEffect(() => {
    if (linkingEmployeeId || resettingPasswordEmployeeId) {
      employeeActionFormRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [linkingEmployeeId, resettingPasswordEmployeeId]);

  useEffect(() => {
    if (activeView === 'employees' && (message || errorMessage)) {
      employeeFeedbackRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [activeView, errorMessage, message]);

  useEffect(() => {
    if (administratorAction) {
      administratorActionFormRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [administratorAction]);

  useEffect(() => {
    if (faceEnrollmentError) {
      faceEnrollmentErrorRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [faceEnrollmentError]);

  const loadAdministrators = useCallback(async () => {
    if (!supabase || !companyId) return;
    setAdministratorsLoading(true);
    setAdministratorsError('');
    try {
      const { data, error } = await supabase.from('profiles')
        .select('id, nome, email, status')
        .eq('company_id', companyId).eq('role', 'admin').order('nome');
      if (error) {
        setAdministrators([]);
        setAdministratorsError(`Não foi possível carregar os administradores: ${error.message}`);
      } else {
        setAdministrators(data || []);
      }
    } catch (error) {
      setAdministrators([]);
      setAdministratorsError(`Não foi possível carregar os administradores: ${error instanceof Error ? error.message : 'erro de conexão desconhecido'}`);
    } finally {
      setAdministratorsLoading(false);
    }
  }, [companyId]);

  useEffect(() => {
    if (isAdmin && activeView === 'administrators') void loadAdministrators();
  }, [activeView, isAdmin, loadAdministrators]);
  const pendingHours = useMemo(() => {
    if (!employeeHoursData) return { punches: null, error: '' };
    try {
      const employee = employeeHoursData.employee;
      return {
        punches: pendingSettlementPunches({
          ...employee, shift: normalizeShift(employee.shift),
          saturdayUntilNoon: Boolean(employee.saturdayUntilNoon),
        }, employeeHoursData.punches, employeeHoursData.settlements),
        error: '',
      };
    } catch (failure) {
      return { punches: null, error: failure instanceof Error ? failure.message : 'Não foi possível calcular as horas pendentes.' };
    }
  }, [employeeHoursData]);
  const overtimeCalculation = useMemo(() => {
    try {
      return { result: calculateMonthlyOvertime(
        pendingHours.punches || [],
        parseWorkSchedule(normalizeShift(employeeHoursData?.employee.shift ?? null)),
        Boolean(employeeHoursData?.employee.saturdayUntilNoon),
        selectedOvertimeMonth,
      ), error: '' };
    } catch (error) {
      return { result: null, error: error instanceof Error ? error.message : 'Não foi possível calcular as horas extras.' };
    }
  }, [pendingHours.punches, employeeHoursData, selectedOvertimeMonth]);
  const monthlyOvertime = overtimeCalculation.result;
  const totalMonthlyOvertimeMinutes =
    monthlyOvertime ? monthlyOvertime.confirmedMinutes + monthlyOvertime.pendingMinutes : 0;
  const isDailyWorker = (employeeHoursData?.employee.modalidade || employees[0]?.modalidade) === 'diarista';
  const workedHours = useMemo(() => calculateWorkedHours(monthlyOvertimePunches), [monthlyOvertimePunches]);
  const pendingWorkedHours = useMemo(() => calculateWorkedHours(pendingHours.punches || []), [pendingHours.punches]);
  const displayedWorkedHours = useMemo(() => workedPeriod
    ? filterWorkedDays(pendingWorkedHours.days, workedPeriod.from, workedPeriod.to)
    : pendingWorkedHours, [pendingWorkedHours, workedPeriod]);
  const scheduleDefaults = parseWorkSchedule(editingEmployee?.shift) || DEFAULT_WORK_SCHEDULE;
  const employeeShift = employees[0]?.shift;
  const nextEmployeeEvent = workedHours.nextEvent;
  const employeeWorkState = workedHours.state;
  const effectiveEmployeePunchEvent = employeeStartsNewShift
    ? 'entrada'
    : getEmployeePunchEvent(employeeWorkState, employeePunchEvent);
  const lastEmployeePunch = monthlyOvertimePunches.length
    ? monthlyOvertimePunches[monthlyOvertimePunches.length - 1]
    : null;

  useEffect(() => {
    const dialog = peopleDialogRef.current;
    if (peopleDialog && dialog && !dialog.open) dialog.showModal();
    if (!peopleDialog && dialog?.open) dialog.close();
  }, [peopleDialog]);

  useEffect(() => {
    if (activeView !== 'point') {
      setManualAttendanceEmployeeId('');
      setManualAttendanceDate(localDate(new Date()));
    }
  }, [activeView]);

  useEffect(() => {
    const openSessionIsNewDay = shouldStartNewDayShift(
      employeeOpenSessionStartedAt,
      employeeShift,
    );
    const startsNewDayShift = openSessionIsNewDay && employeeLastPunchType === 'saida';
    setEmployeeStartsNewShift(startsNewDayShift);
    setEmployeeOpenSessionIsNewDay(openSessionIsNewDay);
    if (startsNewDayShift || employeeWorkState === 'not_started' || employeeWorkState === 'closed') {
      setEmployeePunchEvent('entrada');
    } else if (employeeWorkState === 'on_break') {
      setEmployeePunchEvent('retorno_almoco');
    } else {
      setEmployeePunchEvent('saida_almoco');
    }
  }, [employeeWorkState, employeeOpenSessionStartedAt, employeeLastPunchType, employeeShift]);

  useEffect(() => {
    const loadDashboard = async () => {
      if (!supabase) {
        router.push('/login');
        return;
      }

      const { data, error: sessionError } = await supabase.auth.getSession();
      if (sessionError) {
        setErrorMessage(`Não foi possível verificar a sessão: ${sessionError.message}`);
        setLoading(false);
        return;
      }

      if (!data.session) {
        router.push('/login');
        return;
      }

      setUserEmail(data.session.user.email || '');

      const { data: profile, error: profileError } = await supabase
        .from('profiles')
        .select('company_id, role, status')
        .eq('id', data.session.user.id)
        .maybeSingle();

      if (profileError) {
        setErrorMessage(`Não foi possível carregar seu perfil: ${profileError.message}`);
        setLoading(false);
        return;
      }

      if (!profile) {
        setErrorMessage(
          `Não existe um perfil do sistema para ${data.session.user.email || 'este usuário'}. Crie o perfil em public.profiles no Supabase e vincule-o a uma empresa.`,
        );
        setLoading(false);
        return;
      }

      if (!profile.company_id) {
        setErrorMessage('Seu perfil não está vinculado a uma empresa. Preencha company_id em public.profiles.');
        setLoading(false);
        return;
      }

      if (!['admin', 'gestor', 'funcionario'].includes(profile.role) || profile.status !== 'ativo') {
        setErrorMessage('Seu perfil está inativo ou não tem uma função reconhecida no sistema.');
        setLoading(false);
        return;
      }

      setUserRole(profile.role);
      setActiveView(profile.role === 'funcionario' ? 'point' : 'dashboard');
      setCompanyId(profile.company_id);

      if (profile.role === 'admin' || profile.role === 'gestor') {
        try {
          const faceResponse = await fetch('/api/faces', {
            headers: { Authorization: `Bearer ${data.session.access_token}` },
          });
          const faceResult = await faceResponse.json() as {
            error?: string;
            enrolledEmployeeIds?: string[];
          };
          if (faceResponse.ok && Array.isArray(faceResult.enrolledEmployeeIds)) {
            setFaceEnrolledEmployeeIds(new Set(faceResult.enrolledEmployeeIds));
          } else {
            setErrorMessage(faceResult.error || 'Não foi possível consultar os cadastros faciais.');
          }
        } catch {
          setErrorMessage('Não foi possível consultar os cadastros faciais.');
        }
      }

      const [employeesResult, departmentsResult, attendanceResult] = await Promise.all([
        supabase
          .from('employees')
          .select('id, codigo_registro, nome, cpf, user_id, departamento_id, cargo, jornada, sabado_ate_meio_dia, modalidade, status')
          .eq('company_id', profile.company_id)
          .order('nome')
          .order('id')
          .range(0, 499),
        supabase
          .from('departments')
          .select('id, nome')
          .eq('company_id', profile.company_id)
          .order('nome'),
        supabase
          .from('attendance_records')
          .select('id, employee_id, event_type, recorded_at, location, notes, status, latitude, longitude, accuracy')
          .eq('company_id', profile.company_id)
          .order('recorded_at', { ascending: false })
          .limit(100),
      ]);

      const queryError = employeesResult.error || departmentsResult.error || attendanceResult.error;
      if (queryError) {
        setErrorMessage(`Não foi possível carregar os dados: ${queryError.message}`);
        setLoading(false);
        return;
      }

      const employeeRecords = [...(employeesResult.data || [])];
      let employeePage = employeesResult.data || [];
      while (employeePage.length === 500) {
        const { data, error } = await supabase
          .from('employees')
          .select('id, codigo_registro, nome, cpf, user_id, departamento_id, cargo, jornada, sabado_ate_meio_dia, modalidade, status')
          .eq('company_id', profile.company_id)
          .order('nome')
          .order('id')
          .range(employeeRecords.length, employeeRecords.length + 499);
        if (error) {
          setErrorMessage(`Não foi possível carregar todos os funcionários: ${error.message}`);
          setLoading(false);
          return;
        }
        employeePage = data || [];
        employeeRecords.push(...employeePage);
      }

      const pendingRecords = [];
      const pendingPageSize = 500;
      let pendingOffset = 0;
      while (true) {
        const { data: pendingPage, error: pendingError } = await supabase
          .from('attendance_records')
          .select('id, employee_id, event_type, recorded_at, location, notes, status, latitude, longitude, accuracy')
          .eq('company_id', profile.company_id)
          .eq('status', 'pending')
          .order('recorded_at', { ascending: false })
          .range(pendingOffset, pendingOffset + pendingPageSize - 1);

        if (pendingError) {
          setErrorMessage(`Não foi possível carregar marcações pendentes: ${pendingError.message}`);
          setLoading(false);
          return;
        }

        pendingRecords.push(...(pendingPage || []));
        if (!pendingPage || pendingPage.length < pendingPageSize) break;
        pendingOffset += pendingPageSize;
      }

      const todayRecords: typeof pendingRecords = [];
      if (profile.role === 'admin' || profile.role === 'gestor') {
        const today = localDate(new Date());
        const start = attendanceDateTimeToIso(today);
        const end = attendanceDateTimeToIso(nextAttendanceDate(today));
        let offset = 0;
        while (true) {
          const { data: page, error: todayError } = await supabase
            .from('attendance_records')
            .select('id, employee_id, event_type, recorded_at, location, notes, status, latitude, longitude, accuracy')
            .eq('company_id', profile.company_id)
            .gte('recorded_at', start)
            .lt('recorded_at', end)
            .order('recorded_at', { ascending: false })
            .order('id', { ascending: false })
            .range(offset, offset + 499);
          if (todayError) {
            setTodayLoadError(`Não foi possível carregar todas as marcações de hoje: ${todayError.message}`);
            break;
          }
          todayRecords.push(...(page || []));
          if (!page || page.length < 500) break;
          offset += 500;
        }
      }

      const departmentNames = new Map(
        (departmentsResult.data || []).map((department) => [department.id, department.nome]),
      );
      const loadedEmployees = employeeRecords.map((employee) => ({
        id: employee.id,
        registrationCode: employee.codigo_registro,
        name: employee.nome,
        cpf: employee.cpf,
        hasLogin: Boolean(employee.user_id),
        department: employee.departamento_id
          ? departmentNames.get(employee.departamento_id) || 'Sem departamento'
          : 'Sem departamento',
        role: employee.cargo || '',
        shift: normalizeShift(employee.jornada),
        saturdayUntilNoon: Boolean(employee.sabado_ate_meio_dia),
        modalidade: employee.modalidade === 'diarista' ? 'diarista' as const : 'mensalista' as const,
        modalidadeCadastrada: employee.modalidade === 'mensalista' || employee.modalidade === 'diarista',
        status: normalizeEmployeeStatus(employee.status),
      }));
      const employeeNames = new Map(loadedEmployees.map((employee) => [employee.id, employee.name]));

      setOvertimeLoadError('');
      setMonthlyOvertimePunches([]);
      if (profile.role === 'funcionario' && loadedEmployees[0]) {
        const allRecords: OvertimePunch[] = [];
        const pageSize = 500;
        let offset = 0;
        while (true) {
          const query = supabase
            .from('attendance_records')
            .select('event_type, recorded_at, status, starts_new_shift, work_session_id')
            .eq('company_id', profile.company_id)
            .eq('employee_id', loadedEmployees[0].id);
          const { data: overtimeRecords, error: overtimeError } = await query
            .order('recorded_at', { ascending: true })
            .order('id', { ascending: true })
            .range(offset, offset + pageSize - 1);
          if (overtimeError) {
            setOvertimeLoadError(`Não foi possível carregar as marcações para o cálculo de horas: ${overtimeError.message}`);
            break;
          }
          allRecords.push(...(overtimeRecords || []).map((record) => ({
              type: record.event_type,
              recordedAt: record.recorded_at,
              status: record.status,
              startsNewShift: record.starts_new_shift,
              workSessionId: record.work_session_id,
          })));
          if (!overtimeRecords || overtimeRecords.length < pageSize) {
            setMonthlyOvertimePunches(allRecords);
            break;
          }
          offset += pageSize;
        }
        const { data: openSession, error: sessionReadError } = await supabase
          .from('work_sessions').select('id,started_at').eq('employee_id', loadedEmployees[0].id)
          .eq('status', 'open').limit(1).maybeSingle();
        if (sessionReadError) {
          setEmployeeOpenSessionId(null);
          setEmployeeOpenSessionStartedAt(null);
          setEmployeeStartsNewShift(false);
          setEmployeeOpenSessionIsNewDay(false);
          setOvertimeLoadError(`Não foi possível verificar a jornada aberta: ${sessionReadError.message}`);
        } else {
          setEmployeeOpenSessionId(openSession?.id ?? null);
          setEmployeeOpenSessionStartedAt(openSession?.started_at ?? null);
          const { data: lastPunch, error: lastPunchError } = await supabase
            .from('attendance_records')
            .select('event_type')
            .eq('employee_id', loadedEmployees[0].id)
            .neq('status', 'rejected')
            .order('recorded_at', { ascending: false })
            .order('id', { ascending: false })
            .limit(1)
            .maybeSingle();
          if (lastPunchError) {
            setEmployeeLastPunchType(null);
            setOvertimeLoadError(`Não foi possível consultar a última marcação: ${lastPunchError.message}`);
          } else {
            setEmployeeLastPunchType(lastPunch?.event_type ?? null);
            const startsNewDayShift = shouldStartNewDayShift(
              openSession?.started_at,
              loadedEmployees[0].shift,
            ) && lastPunch?.event_type === 'saida';
            setEmployeeStartsNewShift(startsNewDayShift);
            setEmployeeSessionConflict(
              hasOpenSessionAfterExit(lastPunch?.event_type ?? null, Boolean(openSession)) && !startsNewDayShift,
            );
          }
        }
      }

      setEmployees(loadedEmployees);
      const attendanceById = new Map(
        [...(attendanceResult.data || []), ...pendingRecords, ...todayRecords].map((record) => [record.id, record]),
      );
      setAttendance(
        Array.from(attendanceById.values())
          .sort((left, right) => right.recorded_at.localeCompare(left.recorded_at))
          .map((record) => ({
          id: record.id,
          employeeId: record.employee_id,
          employeeName: employeeNames.get(record.employee_id) || 'Funcionário',
          type: record.event_type,
          date: localDate(new Date(record.recorded_at)),
          time: localTime(new Date(record.recorded_at)),
          location: record.location || '—',
          notes: record.notes || '',
          status: record.status,
            latitude: record.latitude,
            longitude: record.longitude,
            accuracy: record.accuracy,
          })),
      );
      if (profile.role === 'admin' || profile.role === 'gestor') {
        const { data: alertSettings, error: settingsError } = await supabase
          .from('attendance_alert_settings')
          .select('auto_resolve_daily')
          .eq('company_id', profile.company_id)
          .maybeSingle();
        if (settingsError) {
          setAutoResolveAlertsError(`Não foi possível carregar a configuração de encerramento automático: ${settingsError.message}`);
        } else {
          setAutoResolveAlerts(alertSettings?.auto_resolve_daily ?? false);
          setAutoResolveAlertsError('');
        }
        let alertLoadError = '';
        const { error: refreshAlertsError } = await supabase.rpc('refresh_attendance_alerts');
        if (refreshAlertsError) {
          alertLoadError = `Não foi possível atualizar os alertas. Aplique a migration de jornadas contínuas e atualize a página. Detalhe: ${refreshAlertsError.message}`;
        } else {
          const alertRows = [];
          let alertsError: { message: string } | null = null;
          for (let offset = 0; ; offset += 500) {
            const { data: page, error } = await supabase
              .from('attendance_alerts')
              .select('id, employee_id, work_session_id, attendance_record_id, alert_type, severity, description, status, resolution_notes, created_at')
              .eq('company_id', profile.company_id)
              .order('created_at', { ascending: false })
              .order('id', { ascending: false })
              .range(offset, offset + 499);
            if (error) {
              alertsError = error;
              break;
            }
            alertRows.push(...(page || []));
            if (!page || page.length < 500) break;
          }
          if (alertsError) {
            alertLoadError = `Não foi possível carregar os alertas: ${alertsError.message}`;
          } else {
            const rows = alertRows;
            const { data: processingErrors, error: processingErrorsError } = await supabase
              .from('attendance_records')
              .select('id, employee_id, event_type, recorded_at, work_session_error')
              .eq('company_id', profile.company_id)
              .not('work_session_error', 'is', null)
              .order('recorded_at', { ascending: false })
              .limit(100);
            if (processingErrorsError) {
              alertLoadError = `Não foi possível consultar falhas de associação das jornadas: ${processingErrorsError.message}`;
            } else {
              setSessionProcessingErrors((processingErrors || []).map((item) => ({
                id: item.id,
                employeeName: employeeNames.get(item.employee_id) || 'Funcionário',
                eventType: item.event_type,
                recordedAt: item.recorded_at,
                error: item.work_session_error,
              })));
            }
            const sessionIds = Array.from(new Set(rows.flatMap((row) => row.work_session_id ? [row.work_session_id] : [])));
            const sessionMap = new Map<string, { started_at: string; ended_at: string | null; status: string }>();
            const sessionPunches = new Map<string, Array<{ type: string; recordedAt: string; status: string }>>();
            const newShiftByPreviousSession = new Map<string, { employeeId: string; startedAt: string }>();
            if (sessionIds.length) {
              const { data: sessions, error: sessionsError } = await supabase
                .from('work_sessions')
                .select('id, started_at, ended_at, status')
                .in('id', sessionIds);
              const punches = [];
              let punchesError: { message: string } | null = null;
              if (!sessionsError) {
                for (let offset = 0; ; offset += 500) {
                  const { data: page, error } = await supabase.from('attendance_records')
                  .select('id, work_session_id, event_type, recorded_at, status')
                  .in('work_session_id', sessionIds)
                  .in('status', ['confirmed', 'pending'])
                  .order('recorded_at')
                  .order('id')
                  .range(offset, offset + 499);
                  if (error) {
                    punchesError = error;
                    break;
                  }
                  punches.push(...(page || []));
                  if (!page || page.length < 500) break;
                }
              }
              if (sessionsError || punchesError) {
                alertLoadError = `Não foi possível carregar os detalhes das jornadas: ${sessionsError?.message || punchesError?.message}`;
              } else {
                const { data: newShiftEntries, error: newShiftEntriesError } = await supabase
                  .from('attendance_records')
                  .select('employee_id, work_session_id, previous_work_session_id, recorded_at')
                  .in('previous_work_session_id', sessionIds)
                  .eq('event_type', 'entrada')
                  .eq('starts_new_shift', true)
                  .in('status', ['confirmed', 'pending']);
                if (newShiftEntriesError) {
                  alertLoadError = `Não foi possível verificar as novas jornadas iniciadas: ${newShiftEntriesError.message}`;
                } else {
                  for (const entry of newShiftEntries || []) {
                    if (entry.previous_work_session_id && entry.work_session_id) {
                      newShiftByPreviousSession.set(entry.previous_work_session_id, {
                        employeeId: entry.employee_id,
                        startedAt: entry.recorded_at,
                      });
                    }
                  }
                }
                for (const session of sessions || []) {
                  sessionMap.set(session.id, { started_at: session.started_at, ended_at: session.ended_at, status: session.status });
                }
                for (const punch of punches) {
                  if (!punch.work_session_id) continue;
                  const punchesForSession = sessionPunches.get(punch.work_session_id) || [];
                  punchesForSession.push({
                    type: punch.event_type,
                    recordedAt: punch.recorded_at,
                    status: punch.status,
                  });
                  sessionPunches.set(punch.work_session_id, punchesForSession);
                }
              }
            }
            setAttendanceAlerts(rows.map((row) => {
              const session = row.work_session_id ? sessionMap.get(row.work_session_id) : null;
              const punches = row.work_session_id ? sessionPunches.get(row.work_session_id) || [] : [];
              const intervals = punches.length ? getWorkIntervals(punches) : [];
              let workedMilliseconds = intervals.reduce((total, [start, end]) => total + end - start, 0);
              let breakMilliseconds = 0;
              let breakStartedAt: number | null = null;
              for (const punch of punches) {
                const timestamp = Date.parse(punch.recordedAt);
                if (punch.type === 'saida_almoco') breakStartedAt = timestamp;
                if (punch.type === 'retorno_almoco' && breakStartedAt !== null) {
                  breakMilliseconds += timestamp - breakStartedAt;
                  breakStartedAt = null;
                }
              }
              if (session?.status === 'open' && punches.length) {
                const now = Date.now();
                if (breakStartedAt !== null) breakMilliseconds += now - breakStartedAt;
                else {
                  const lastPunch = punches[punches.length - 1];
                  if (lastPunch.type === 'entrada' || lastPunch.type === 'retorno_almoco') {
                    workedMilliseconds += now - Date.parse(lastPunch.recordedAt);
                  }
                }
              }
              const employee = loadedEmployees.find((item) => item.id === row.employee_id);
              const nextShift = row.work_session_id ? newShiftByPreviousSession.get(row.work_session_id) : null;
              const newShiftStartedAt = nextShift && nextShift.employeeId === row.employee_id ? nextShift.startedAt : null;
              return {
                id: row.id,
                employeeId: row.employee_id,
                employeeName: employee?.name || 'Funcionário',
                workSessionId: row.work_session_id,
                attendanceRecordId: row.attendance_record_id,
                alertType: row.alert_type,
                severity: row.severity,
                description: row.description,
                status: row.status,
                resolutionNotes: row.resolution_notes || '',
                createdAt: row.created_at,
                sessionStatus: session?.status || null,
                startedAt: session?.started_at || null,
                endedAt: session?.ended_at || null,
                newShiftStartedAt,
                workedMinutes: session && session.status !== 'needs_review' ? Math.floor(workedMilliseconds / 60000) : null,
                breakMinutes: session && session.status !== 'needs_review' ? Math.floor(breakMilliseconds / 60000) : null,
              };
            }));
          }
        }
        setAlertsLoadError(alertLoadError);
      }
      setLoading(false);
    };

    loadDashboard();
  }, [router]);

  const stats = useMemo(() => {
    const people = dashboardPeople(employees, attendance, localDate(new Date()));
    const activeEmployees = people.collaborators;
    const activeEmployeeIds = new Set(activeEmployees.map((employee) => employee.id));
    const today = localDate(new Date());
    const present = people.present.length;
    const late = people.late.length;
    const monthStart = `${today.slice(0, 7)}-01`;
    const monthlyEntries = attendance.filter((item) => item.date >= monthStart);
    const validMonthlyEntries = monthlyEntries.filter((item) => item.status !== 'rejected');

    return {
      employees: activeEmployees.length,
      present,
      late,
      monthlyEntries: monthlyEntries.length,
      monthlyActiveEmployees: new Set(
        validMonthlyEntries
          .filter((item) => item.type === 'entrada' && activeEmployeeIds.has(item.employeeId))
          .map((item) => item.employeeId),
      ).size,
      activeTeam: present,
      missing: people.missing.length,
      departmentCount: new Set(activeEmployees.map((employee) => employee.department)).size,
      people,
    };
  }, [attendance, employees]);
  const actionableIncompleteShiftAlerts = useMemo(
    () => attendanceAlerts.filter(isUnclosedShiftFollowedByNewShift),
    [attendanceAlerts],
  );
  const filteredAttendanceAlerts = useMemo(() => actionableIncompleteShiftAlerts.filter((alert) => {
    const date = localDate(new Date(alert.startedAt || alert.createdAt));
    return (!alertEmployeeFilter || alert.employeeId === alertEmployeeFilter) &&
      (!alertStatusFilter || alert.status === alertStatusFilter) &&
      (!alertFrom || date >= alertFrom) &&
      (!alertTo || date <= alertTo);
  }), [actionableIncompleteShiftAlerts, alertEmployeeFilter, alertFrom, alertStatusFilter, alertTo]);

  const handleReportSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrorMessage('');
    setMessage('');

    if (!supabase || !companyId) {
      setErrorMessage('Não foi possível acessar a empresa da sessão. Entre novamente no sistema.');
      return;
    }

    if (!reportFrom || !reportTo || reportFrom > reportTo) {
      setErrorMessage('Informe um período válido: a data inicial deve ser anterior ou igual à final.');
      return;
    }

    let startIso: string;
    let endIso: string;
    try {
      startIso = attendanceDateTimeToIso(reportFrom);
      endIso = attendanceDateTimeToIso(nextAttendanceDate(reportTo));
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Não foi possível determinar o período do relatório.');
      return;
    }

    setReportLoading(true);
    setReportLoaded(false);
    setReportReceipts([]);
    const records: Array<{
      id: string;
      employee_id: string;
      work_session_id: string | null;
      event_type: AttendanceEntry['type'];
      recorded_at: string;
      location: string | null;
      notes: string | null;
      status: string;
      latitude: number | null;
      longitude: number | null;
      accuracy: number | null;
      starts_new_shift: boolean;
    }> = [];
    const pageSize = 500;
    let offset = 0;

    while (true) {
      let query = supabase
        .from('attendance_records')
        .select('id, employee_id, work_session_id, event_type, recorded_at, location, notes, status, latitude, longitude, accuracy, starts_new_shift')
        .eq('company_id', companyId)
        .order('recorded_at', { ascending: true })
        .order('id', { ascending: true });

      if (reportEmployeeId) {
        query = query.eq('employee_id', reportEmployeeId);
      }

      const { data, error } = await query.range(offset, offset + pageSize - 1);

      if (error) {
        setErrorMessage(`Não foi possível gerar o relatório: ${error.message}`);
        setReportLoading(false);
        return;
      }

      records.push(...(data || []));
      if (!data || data.length < pageSize) break;
      offset += pageSize;
    }

    if (isAdmin && reportEmployeeId) {
      try {
        setReportReceipts(await fetchEmployeeReceipts(companyId, {
          employeeId: reportEmployeeId, from: reportFrom, to: reportTo, activeOnly: true,
        }));
      } catch (error) {
        setErrorMessage(error instanceof Error ? error.message : 'Não foi possível consultar os recibos.');
        setReportLoading(false);
        return;
      }
    }

    const reportEmployees = reportEmployeeId
      ? employees.filter((employee) => employee.id === reportEmployeeId)
      : employees;
    try {
      const reportPunches = records.map((record) => ({
        id: record.id,
        employeeId: record.employee_id,
        workSessionId: record.work_session_id,
        type: record.event_type,
        recordedAt: record.recorded_at,
        status: record.status,
        startsNewShift: record.starts_new_shift,
      }));
      setReportOvertime(calculateReportOvertime(
        reportEmployees,
        reportPunches,
        reportFrom,
        reportTo,
      ));
      setReportTimesheet(isAdmin ? buildReportTimesheet(reportEmployees, reportPunches, reportFrom, reportTo) : null);
    } catch (error) {
      setErrorMessage(`Não foi possível calcular as horas extras do relatório: ${error instanceof Error ? error.message : 'Erro desconhecido.'}`);
      setReportLoading(false);
      return;
    }

    const employeeNames = new Map(employees.map((employee) => [employee.id, employee.name]));
    setReportEntries(
      records.filter((record) => Date.parse(record.recorded_at) >= Date.parse(startIso) &&
        Date.parse(record.recorded_at) < Date.parse(endIso)).map((record) => ({
        id: record.id,
        employeeId: record.employee_id,
        employeeName: employeeNames.get(record.employee_id) || 'Funcionário',
        type: record.event_type,
        date: localDate(new Date(record.recorded_at)),
        time: localTime(new Date(record.recorded_at)),
        location: record.location || '—',
        notes: record.notes || '',
        status: record.status,
        latitude: record.latitude,
        longitude: record.longitude,
        accuracy: record.accuracy,
      })),
    );
    setReportLoaded(true);
    setReportLoading(false);
  };

  const handleReportExport = () => {
    if (reportExportType === 'dia' && (!isAdmin || !reportTimesheet)) {
      setErrorMessage('Não foi possível exportar o quadro por dia. Consulte o período novamente.');
      return;
    }
    const headers = [
      'Funcionário',
      'Data',
      'Hora',
      'Tipo',
      'Status',
      'Local informado',
      'Latitude',
      'Longitude',
      'Precisão GPS (m)',
      'Observações',
    ];
    const rows = reportEntries.map((entry) => [
      entry.employeeName,
      entry.date,
      entry.time,
      displayEventType(entry.type),
      entry.status,
      entry.location,
      entry.latitude?.toString() || '',
      entry.longitude?.toString() || '',
      entry.accuracy?.toString() || '',
      entry.notes,
    ]);
    const exportRows = reportExportType === 'dia' && reportTimesheet
      ? buildTimesheetExportRows(reportTimesheet)
      : [headers, ...rows];
    const csv = exportRows
      .map((row) => row.map((field) => csvField(field)).join(';'))
      .join('\r\n');
    const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const downloadLink = document.createElement('a');
    downloadLink.href = url;
    const employeeSuffix = reportEmployeeId
      ? `_${employees.find((employee) => employee.id === reportEmployeeId)?.name.replace(/[^A-Za-z0-9-]+/g, '_') || 'funcionario'}`
      : '';
    const typeSuffix = reportExportType === 'dia' ? '_por_dia' : '';
    downloadLink.download = `anbelo-ponto${typeSuffix}${employeeSuffix}_${reportFrom}_${reportTo}.csv`;
    downloadLink.click();
    URL.revokeObjectURL(url);
  };

  const handlePrintTimesheet = (allEmployees = false) => {
    if (timesheetOriginalTitleRef.current !== null) {
      setErrorMessage('A impressão anterior ainda está aberta.');
      return;
    }
    try {
      const employeeName: string | null = reportEmployeeId
        ? employees.find((employee) => employee.id === reportEmployeeId)?.name ?? null
        : null;
      if (reportEmployeeId && employeeName === null) throw new Error('Funcionário não encontrado. Consulte o período novamente.');
      const title = formatTimesheetPdfTitle(employeeName, reportFrom, reportTo);
      timesheetOriginalTitleRef.current = document.title;
      document.title = title;
      document.body.classList.add('print-timesheet');
      if (allEmployees) document.body.classList.add('print-timesheet-all');
      window.print();
    } catch (error) {
      clearTimesheetPrint();
      setErrorMessage(`Não foi possível abrir a impressão: ${error instanceof Error ? error.message : 'erro desconhecido'}.`);
    }
  };

  const handleEmployeeSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const formData = new FormData(form);
    const name = String(formData.get('name') || '').trim();
    const cpf = String(formData.get('cpf') || '').trim();
    const department = String(formData.get('department') || '').trim();
    const role = String(formData.get('role') || '').trim();
    const flexibleSchedule = formData.get('flexibleSchedule') === 'on';
    const saturdayUntilNoon = formData.get('saturdayUntilNoon') === 'on';
    const modalidade = String(formData.get('modalidade') || '');
    const schedule: WorkSchedule = {
      start: String(formData.get('workStart') || ''),
      lunchStart: String(formData.get('lunchStart') || ''),
      lunchEnd: String(formData.get('lunchEnd') || ''),
      end: String(formData.get('workEnd') || ''),
    };

    const shift = flexibleSchedule ? 'Flexível' : serializeWorkSchedule(schedule);
    const status = String(formData.get('status') || 'Ativo');
    const accountEmail = String(formData.get('accountEmail') || '').trim();
    const accountPassword = String(formData.get('accountPassword') || '');

    if (!supabase || !companyId || !name || !cpf || !department || !role) return;
    if (modalidade !== 'mensalista' && modalidade !== 'diarista') {
      setErrorMessage('Selecione uma modalidade válida para o funcionário.');
      return;
    }
    if (!flexibleSchedule && !isValidWorkSchedule(schedule)) {
      setErrorMessage('Confira os horários: entrada, saída para almoço, retorno do almoço e saída devem estar em ordem.');
      return;
    }
    if (!editingEmployee && (!accountEmail || !accountPassword)) {
      setErrorMessage('Informe o e-mail e a senha inicial para criar o acesso do funcionário.');
      return;
    }

    setSaving(true);
    setMessage('');
    setErrorMessage('');

    let duplicateQuery = supabase
      .from('employees')
      .select('id, cpf')
      .eq('company_id', companyId);
    duplicateQuery = cpfDigits(cpf).length === 11
      ? duplicateQuery.like('cpf', cpfSearchPattern(cpf))
      : duplicateQuery.eq('cpf', cpf);
    if (editingEmployee) {
      duplicateQuery = duplicateQuery.neq('id', editingEmployee.id);
    }
    const { data: matches, error: duplicateError } = await duplicateQuery;

    if (duplicateError) {
      setErrorMessage(`Não foi possível verificar o CPF: ${duplicateError.message}`);
      setSaving(false);
      return;
    }

    if (matches?.some((employee) => sameCpf(cpf, employee.cpf))) {
      setErrorMessage('Já existe um funcionário cadastrado com esse CPF nesta empresa.');
      setSaving(false);
      return;
    }

    if (!editingEmployee) {
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
      if (sessionError || !sessionData.session) {
        setErrorMessage('Sua sessão expirou. Entre novamente para cadastrar o funcionário.');
        setSaving(false);
        return;
      }

      let response: Response;
      let result: {
        error?: string;
        employeeId?: string;
        registrationCode?: string | null;
        warning?: string;
      };
      try {
        response = await fetch('/api/employees', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${sessionData.session.access_token}`,
          },
          body: JSON.stringify({
            name,
            email: accountEmail,
            password: accountPassword,
            cpf,
            department,
            jobTitle: role,
            shift,
            saturdayUntilNoon,
            modalidade,
            status,
          }),
        });
        result = await response.json() as typeof result;
      } catch {
        setErrorMessage('Não foi possível conectar ao servidor para criar o acesso do funcionário.');
        setSaving(false);
        return;
      }

      const employeeId = result.employeeId;
      if (!response.ok || typeof employeeId !== 'string') {
        setErrorMessage(result.error || 'Não foi possível criar o funcionário e sua conta de acesso.');
        setSaving(false);
        return;
      }

      setEmployees((current) => [
        ...current,
        {
          id: employeeId,
          registrationCode: result.registrationCode || '—',
          name,
          cpf,
          hasLogin: true,
          department,
          role,
          shift,
          saturdayUntilNoon,
          modalidade,
          modalidadeCadastrada: true,
          status,
        },
      ]);
      setMessage(
        result.registrationCode
          ? `Funcionário cadastrado com o código ${result.registrationCode}. Ele já pode entrar com o nome ${name} e a senha inicial definida.`
          : result.warning || `Funcionário cadastrado. Ele já pode entrar com o nome ${name} e a senha inicial definida.`,
      );
      setSaving(false);
      form.reset();
      return;
    }

    let { data: departmentRecord, error: departmentError } = await supabase
      .from('departments')
      .select('id')
      .eq('company_id', companyId)
      .eq('nome', department)
      .limit(1)
      .maybeSingle();

    if (!departmentError && !departmentRecord) {
      const result = await supabase
        .from('departments')
        .insert({ company_id: companyId, nome: department })
        .select('id')
        .single();
      departmentRecord = result.data;
      departmentError = result.error;
    }

    if (departmentError || !departmentRecord) {
      setErrorMessage(`Não foi possível salvar o departamento: ${departmentError?.message || 'registro não retornado'}`);
      setSaving(false);
      return;
    }

    const employeePayload = {
      company_id: companyId,
      nome: name,
      cpf,
      departamento_id: departmentRecord.id,
      cargo: role,
      jornada: shift,
      sabado_ate_meio_dia: saturdayUntilNoon,
      modalidade,
      situacao: status === 'Arquivado' ? 'inativo' : status.toLowerCase(),
      status: status === 'Arquivado' ? 'Inativo' : status,
    };
    const employeeQuery = editingEmployee
      ? supabase
          .from('employees')
          .update(employeePayload)
          .eq('id', editingEmployee.id)
          .eq('company_id', companyId)
          .select('id')
          .single()
      : supabase
          .from('employees')
          .insert(employeePayload)
          .select('id')
          .single();
    const { data: employeeRecord, error: employeeError } = await employeeQuery;

    if (employeeError || !employeeRecord) {
      setErrorMessage(`Não foi possível salvar o funcionário: ${employeeError?.message || 'registro não retornado'}`);
      setSaving(false);
      return;
    }

    const savedEmployee: Employee = {
      id: employeeRecord.id,
      registrationCode: editingEmployee?.registrationCode || '',
      name,
      cpf,
      hasLogin: editingEmployee?.hasLogin || false,
      department,
      role,
      shift,
      saturdayUntilNoon,
      modalidade,
      modalidadeCadastrada: true,
      status: normalizeEmployeeStatus(status),
    };
    setEmployees((current) =>
      editingEmployee
        ? current.map((employee) => employee.id === editingEmployee.id ? savedEmployee : employee)
        : [...current, savedEmployee],
    );
    setMessage(editingEmployee ? 'Funcionário atualizado no Supabase.' : 'Funcionário cadastrado no Supabase.');
    setSaving(false);
    setEditingEmployee(null);
    form.reset();
  };

  const handleReviewAttendance = async (
    entry: AttendanceEntry,
    status: 'confirmed' | 'rejected',
  ) => {
    if (!supabase) {
      setErrorMessage('Supabase não está configurado.');
      return;
    }

    setSaving(true);
    setMessage('');
    setErrorMessage('');

    const { error } = await supabase.rpc('review_attendance_record', {
      p_record_id: entry.id,
      p_status: status,
    });

    if (error) {
      setErrorMessage(`Não foi possível revisar a marcação: ${error.message}`);
      setSaving(false);
      return;
    }

    setAttendance((current) =>
      current.map((item) => item.id === entry.id ? { ...item, status } : item),
    );
    setSelectedReviewIds((current) => {
      const next = new Set(current);
      next.delete(entry.id);
      return next;
    });
    setMessage(status === 'confirmed' ? 'Marcação confirmada.' : 'Marcação rejeitada.');
    setSaving(false);
  };

  const handleConfirmFilteredAttendance = async (selection: 'selected' | 'all') => {
    const client = supabase;
    if (!client) {
      setErrorMessage('Supabase não está configurado.');
      return;
    }
    const records = selection === 'selected' ? selectedPendingAttendance : filteredPendingAttendance;
    if (saving || bulkReviewInFlight.current || bulkReviewNeedsReload || !records.length) return;

    const scope = reviewEmployeeId
      ? `do funcionário ${records[0].employeeName}`
      : 'de todos os funcionários';
    const description = selection === 'selected' ? 'selecionada(s)' : 'exibida(s)';
    if (!window.confirm(`Confirmar ${records.length} marcação(ões) pendente(s) ${description} ${scope}?`)) return;

    bulkReviewInFlight.current = true;
    setSaving(true);
    setMessage('');
    setErrorMessage('');

    const { confirmedIds, error } = await confirmAttendanceRecords(
      records.map((entry) => entry.id),
      async (id) => client.rpc('review_attendance_record', {
        p_record_id: id,
        p_status: 'confirmed',
      }),
    );
    const confirmed = new Set(confirmedIds);
    setAttendance((current) =>
      current.map((item) => confirmed.has(item.id) ? { ...item, status: 'confirmed' } : item),
    );
    setSelectedReviewIds((current) => new Set(Array.from(current).filter((id) => !confirmed.has(id))));
    if (error) {
      setBulkReviewNeedsReload(true);
      setErrorMessage(
        `A confirmação em lote foi interrompida: ${error}. ${confirmedIds.length} de ${records.length} marcação(ões) tiveram confirmação comprovada. A situação da marcação interrompida pode ser incerta. Atualize a página e confira os registros antes de tentar novamente.`,
      );
    } else {
      setMessage(`${confirmedIds.length} marcação(ões) confirmada(s).`);
    }
    bulkReviewInFlight.current = false;
    setSaving(false);
  };

  const handleReviewAlert = async (
    alert: AttendanceAlert,
    status: AttendanceAlert['status'],
  ) => {
    if (!supabase) {
      setErrorMessage('Supabase não está configurado.');
      return;
    }
    const notes = alertNotes[alert.id] || '';
    if (status === 'resolved' && !notes.trim()) {
      setErrorMessage('Informe a justificativa/providência antes de resolver o alerta.');
      return;
    }
    setSaving(true);
    setMessage('');
    setErrorMessage('');
    const { error } = await supabase.rpc('review_attendance_alert', {
      p_alert_id: alert.id,
      p_status: status,
      p_resolution_notes: notes.trim() || null,
    });
    if (error) {
      setErrorMessage(`Não foi possível atualizar o alerta: ${error.message}`);
      setSaving(false);
      return;
    }
    setAttendanceAlerts((current) => current.map((item) =>
      item.id === alert.id ? {
        ...item,
        status,
        resolutionNotes: notes.trim() || item.resolutionNotes,
      } : item));
    setMessage('Situação do alerta atualizada e registrada na auditoria.');
    setSaving(false);
  };

  const handleAutoResolveAlerts = async (enabled: boolean) => {
    if (!supabase) {
      setAutoResolveAlertsError('Supabase não está configurado.');
      return;
    }

    setSaving(true);
    setMessage('');
    setAutoResolveAlertsError('');
    try {
      const { error } = await supabase.rpc('set_daily_alert_auto_resolution', { p_enabled: enabled });
      if (error) {
        setAutoResolveAlertsError(`Não foi possível alterar o encerramento automático: ${error.message}`);
      } else {
        setAutoResolveAlerts(enabled);
        setMessage(enabled ? 'Encerramento automático ativado para esta empresa.' : 'Encerramento automático desativado para esta empresa.');
      }
    } catch (error) {
      setAutoResolveAlertsError(`Não foi possível alterar o encerramento automático: ${error instanceof Error ? error.message : 'erro de conexão desconhecido'}`);
    } finally {
      setSaving(false);
    }
  };

  const handleAdministratorSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!supabase) {
      setErrorMessage('O sistema de autenticação não está configurado.');
      return;
    }

    const form = event.currentTarget;
    const formData = new FormData(form);
    const name = String(formData.get('administratorName') || '').trim();
    const email = String(formData.get('administratorEmail') || '').trim();
    const password = String(formData.get('administratorPassword') || '');
    if (!name || !email || !password) {
      setErrorMessage('Preencha nome, e-mail e senha do novo administrador.');
      return;
    }

    setSaving(true);
    setMessage('');
    setErrorMessage('');
    const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
    if (sessionError || !sessionData.session) {
      setErrorMessage('Sua sessão expirou. Entre novamente para cadastrar um administrador.');
      setSaving(false);
      return;
    }

    let response: Response;
    let result: { error?: string; success?: boolean; name?: string; email?: string };
    try {
      response = await fetch('/api/administrators', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessionData.session.access_token}`,
        },
        body: JSON.stringify({ name, email, password }),
      });
      result = await response.json() as typeof result;
    } catch {
      setErrorMessage('Não foi possível conectar ao servidor para criar o administrador.');
      setSaving(false);
      return;
    }

    if (!response.ok || !result.success) {
      setErrorMessage(result.error || 'Não foi possível criar o administrador.');
      setSaving(false);
      return;
    }

    setMessage(`Administrador ${result.name || name} cadastrado com acesso completo à empresa.`);
    setSaving(false);
    form.reset();
    await loadAdministrators();
  };

  const handleAdministratorChange = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!supabase || !administratorAction) {
      setErrorMessage('Não foi possível identificar a operação ou a sessão.');
      return;
    }
    const form = event.currentTarget;
    const formData = new FormData(form);
    const value = String(formData.get('value') || '').trim();
    const currentPassword = String(formData.get('currentPassword') || '');
    const passwordValue = String(formData.get('value') || '');
    if (!currentPassword || (administratorAction.action === 'name' ? !value : !passwordValue)) {
      setErrorMessage('Preencha os dados e sua senha atual.');
      return;
    }
    setSaving(true);
    setMessage('');
    setErrorMessage('');
    try {
      const { data, error } = await supabase.auth.getSession();
      if (error || !data.session) {
        setErrorMessage('Sua sessão expirou. Entre novamente.');
        return;
      }
      const response = await fetch(`/api/administrators/${administratorAction.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${data.session.access_token}` },
        body: JSON.stringify(administratorAction.action === 'name'
          ? { action: 'name', name: value, currentPassword }
          : { action: 'password', password: passwordValue, currentPassword }),
      });
      const result: { success?: boolean; error?: string; changed?: boolean } = await response.json();
      if (!response.ok || !result.success) {
        setErrorMessage(result.error || 'Não foi possível alterar o administrador.');
        if (result.changed || response.status === 409) {
          setAdministratorAction(null);
          await loadAdministrators();
        }
        return;
      }
      setMessage(administratorAction.action === 'name' ? 'Nome do administrador atualizado.' : 'Senha do administrador alterada.');
      setAdministratorAction(null);
      form.reset();
      await loadAdministrators();
    } catch (error) {
      setErrorMessage(`Não foi possível confirmar a alteração: ${error instanceof Error ? error.message : 'erro de conexão desconhecido'}. Verifique a conta antes de tentar novamente.`);
    } finally {
      setSaving(false);
    }
  };

  const handleAttendanceSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const formData = new FormData(form);
    const employeeId = String(formData.get('employeeId') || '');
    const employee = isEmployee
      ? employees[0]
      : employees.find((item) => item.id === employeeId);

    if (!supabase || !companyId || !employee) {
      setErrorMessage(
        isEmployee
          ? 'Sua conta ainda não está vinculada a um cadastro ativo de funcionário. Peça ao administrador para vincular seu usuário.'
          : 'Selecione um funcionário cadastrado antes de registrar o ponto.',
      );
      return;
    }

    const location = String(formData.get('location') || 'N/A').trim();
    const notes = String(formData.get('notes') || '').trim();

    if (isEmployee) {
      if (!employeePunchEvent || overtimeLoadError || employeeSessionConflict) {
        setErrorMessage('Não foi possível continuar a jornada. Solicite a revisão das marcações ao administrador.');
        return;
      }
      if (employeeStartsNewShift && !employeeOpenSessionId) {
        setErrorMessage('Não foi possível identificar a jornada anterior. Atualize a página e confira suas marcações.');
        return;
      }

      if (employeeStartsNewShift && !employeeOpenSessionIsNewDay && !window.confirm(
        'Iniciar uma nova jornada? A jornada anterior continuará incompleta e será enviada para revisão. Não serão criados horários de saída.',
      )) return;

      if (employeePunchInFlight.current) return;
      employeePunchInFlight.current = true;
      setSaving(true);
      setMessage('');
      setErrorMessage('');
      let locationSnapshot: LocationSnapshot;
      try {
        locationSnapshot = await requestAttendanceLocation();
      } catch (error) {
        setErrorMessage(error instanceof Error ? error.message : 'Não foi possível obter sua localização.');
        employeePunchInFlight.current = false;
        setSaving(false);
        return;
      }

      let recordId: string | null = null;
      let punchError: { message: string } | null = null;
      try {
        const commonParams = {
          p_request_id: crypto.randomUUID(),
          p_location: location || null,
          p_notes: notes || null,
          p_latitude: locationSnapshot.latitude,
          p_longitude: locationSnapshot.longitude,
          p_accuracy: locationSnapshot.accuracy,
        };
        let punchResult;
        if (employeeStartsNewShift) {
          punchResult = await supabase.rpc('record_new_shift_after_incomplete', {
            ...commonParams, p_previous_session_id: employeeOpenSessionId,
          });
        } else {
          punchResult = await supabase.rpc('record_own_attendance', {
            ...commonParams, p_event_type: effectiveEmployeePunchEvent,
          });
        }
        recordId = punchResult.data;
        punchError = punchResult.error;
      } catch (error) {
        setErrorMessage(`Não foi possível registrar seu ponto: ${error instanceof Error ? error.message : 'erro de conexão desconhecido'}`);
        employeePunchInFlight.current = false;
        setSaving(false);
        return;
      }

      if (punchError || !recordId) {
        setErrorMessage(`Não foi possível registrar seu ponto: ${punchError?.message || 'registro não retornado'}`);
        employeePunchInFlight.current = false;
        setSaving(false);
        return;
      }

      const { data: savedPunch, error: savedPunchError } = await supabase
        .from('attendance_records')
        .select('event_type, recorded_at, status, starts_new_shift, work_session_id')
        .eq('id', recordId)
        .single();
      if (savedPunchError || !savedPunch) {
        setErrorMessage('O ponto foi registrado, mas não foi possível atualizar o horário na tela. Atualize a página antes de fazer outra marcação.');
        employeePunchInFlight.current = false;
        setSaving(false);
        return;
      }

      const recordedAt = new Date(savedPunch.recorded_at);
      setAttendance((current) => [
        {
          id: recordId,
          employeeId: employee.id,
          employeeName: employee.name,
          type: savedPunch.event_type,
          date: localDate(recordedAt),
          time: localTime(recordedAt),
          location: location || '—',
          notes,
          status: savedPunch.status,
          latitude: locationSnapshot.latitude,
          longitude: locationSnapshot.longitude,
          accuracy: locationSnapshot.accuracy,
        },
        ...current,
      ]);
      setMonthlyOvertimePunches((current) => [
        ...current,
        {
          type: savedPunch.event_type,
          recordedAt: savedPunch.recorded_at,
          status: savedPunch.status,
          startsNewShift: savedPunch.starts_new_shift,
          workSessionId: savedPunch.work_session_id,
        },
      ]);
      setEmployeeHoursVersion((version) => version + 1);
      setMessage(
        `${displayEventType(savedPunch.event_type)} registrada às ${localTime(recordedAt)} (horário de Mato Grosso do Sul), com localização GPS (precisão aproximada de ${Math.round(locationSnapshot.accuracy)} m) e enviada para revisão.${savedPunch.starts_new_shift ? ' A jornada anterior permanece incompleta e foi sinalizada para revisão.' : ''}`,
      );
      if (savedPunch.event_type === 'entrada') {
        setEmployeeOpenSessionId(savedPunch.work_session_id);
        setEmployeeOpenSessionStartedAt(savedPunch.recorded_at);
      }
      if (savedPunch.event_type === 'saida') {
        setEmployeeOpenSessionId(null);
        setEmployeeOpenSessionStartedAt(null);
      }
      setEmployeeLastPunchType(savedPunch.event_type);
      setEmployeeStartsNewShift(false);
      if (effectiveEmployeePunchEvent === 'saida') {
        setEmployeePunchEvent('entrada');
      } else if (effectiveEmployeePunchEvent === 'entrada' || effectiveEmployeePunchEvent === 'retorno_almoco') {
        setEmployeePunchEvent('saida_almoco');
      } else {
        setEmployeePunchEvent('retorno_almoco');
      }
      employeePunchInFlight.current = false;
      setSaving(false);
      form.reset();
      return;
    }

    const type = String(formData.get('type') || 'entrada') as AttendanceEntry['type'];
    const date = String(formData.get('date') || localDate(new Date()));
    const time = String(formData.get('time') || localTime(new Date()));
    const { data: sessionData, error: sessionError } = await supabase.auth.getSession();

    if (sessionError || !sessionData.session) {
      setErrorMessage(sessionError?.message || 'Sua sessão expirou. Entre novamente.');
      router.push('/login');
      return;
    }

    setSaving(true);
    setMessage('');
    setErrorMessage('');
    let recordedAt: string;
    try {
      recordedAt = attendanceDateTimeToIso(date, time);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : 'Não foi possível determinar o horário da marcação.');
      setSaving(false);
      return;
    }
    const { data: record, error: insertError } = await supabase
      .from('attendance_records')
      .insert({
        employee_id: employee.id,
        company_id: companyId,
        source: 'web',
        event_type: type,
        recorded_at: recordedAt,
        timezone: ATTENDANCE_TIME_ZONE,
        status: 'pending',
        location: location || null,
        notes: notes || null,
        recorded_by: sessionData.session.user.id,
      })
      .select('id')
      .single();

    if (insertError || !record) {
      setErrorMessage(`Não foi possível registrar o ponto: ${insertError?.message || 'registro não retornado'}`);
      setSaving(false);
      return;
    }

    setAttendance((current) => [
      {
        id: record.id,
        employeeId: employee.id,
        employeeName: employee.name,
        type,
        date,
        time,
        location: location || '—',
        notes,
        status: 'pending',
        latitude: null,
        longitude: null,
        accuracy: null,
      },
      ...current,
    ]);
    const [savedResult, alertsResult] = await Promise.all([
      supabase.from('attendance_records').select('work_session_id, work_session_error').eq('id', record.id).single(),
      supabase.from('attendance_alerts').select('id').eq('attendance_record_id', record.id)
        .eq('alert_type', 'inconsistent_sequence').limit(1),
    ]);
    if (savedResult.error || alertsResult.error || !savedResult.data) {
      setErrorMessage('A marcação foi salva, mas não foi possível verificar a jornada. Confira as marcações no relatório; não registre a mesma marcação novamente.');
    } else if (savedResult.data.work_session_error || !savedResult.data.work_session_id || alertsResult.data.length) {
      setErrorMessage('A marcação foi salva, mas a jornada precisa de revisão. Confira a sequência de marcações no relatório e lance os horários faltantes; não registre a mesma marcação novamente.');
    } else {
      setMessage('Marcação salva no Supabase como pendente de confirmação.');
    }
    setSaving(false);
    clearManualAttendanceInputs(form);
  };

  const handleLinkEmployeeAccount = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const formData = new FormData(form);
    const employeeId = String(formData.get('employeeId') || '');
    const email = String(formData.get('accountEmail') || '').trim();
    const employee = employees.find((item) => item.id === employeeId);

    if (!supabase || !employee || !email) {
      setErrorMessage('Selecione um funcionário e informe o e-mail da conta Auth.');
      return;
    }

    setSaving(true);
    setMessage('');
    setErrorMessage('');
    const { error } = await supabase.rpc('link_employee_auth_account', {
      p_employee_id: employee.id,
      p_email: email,
    });

    if (error) {
      setErrorMessage(`Não foi possível vincular a conta: ${error.message}`);
      setSaving(false);
      return;
    }

    setEmployees((current) =>
      current.map((item) => item.id === employee.id ? { ...item, hasLogin: true } : item),
    );
    setLinkingEmployeeId('');
    setMessage(`Conta vinculada ao cadastro de ${employee.name}. O funcionário entra com o nome cadastrado e a senha da conta.`);
    setSaving(false);
    form.reset();
  };

  const handleResetEmployeePassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const formData = new FormData(form);
    const employeeId = String(formData.get('employeeId') || '');
    const password = String(formData.get('password') || '');
    const passwordConfirmation = String(formData.get('passwordConfirmation') || '');
    const employee = employees.find((item) => item.id === employeeId);

    if (!supabase || !employee || !employee.hasLogin) {
      setErrorMessage('Selecione um funcionário com conta de acesso vinculada.');
      return;
    }
    if (password.length < 8 || password.length > 72) {
      setErrorMessage('A senha temporária deve ter entre 8 e 72 caracteres.');
      return;
    }
    if (password !== passwordConfirmation) {
      setErrorMessage('As senhas não conferem.');
      return;
    }

    const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
    if (sessionError || !sessionData.session) {
      setErrorMessage('Sua sessão expirou. Entre novamente para redefinir a senha.');
      return;
    }

    setSaving(true);
    setMessage('');
    setErrorMessage('');

    let response: Response;
    let result: { error?: string; success?: boolean };
    try {
      response = await fetch(`/api/employees/${encodeURIComponent(employee.id)}/password`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${sessionData.session.access_token}`,
        },
        body: JSON.stringify({ password }),
      });
      result = await response.json() as typeof result;
    } catch {
      setErrorMessage('Não foi possível conectar ao servidor para redefinir a senha.');
      setSaving(false);
      return;
    }

    if (!response.ok || !result.success) {
      setErrorMessage(result.error || 'Não foi possível redefinir a senha.');
      setSaving(false);
      return;
    }

    setResettingPasswordEmployeeId('');
    setMessage(`Senha redefinida para ${employee.name}. Entregue a senha temporária em particular.`);
    setSaving(false);
    form.reset();
  };

  const handleFaceEnrollmentCameraError = useCallback((cameraError: Error) => {
    setFaceCameraUnavailable(true);
    setFaceEnrollmentError(cameraError.message);
  }, []);

  const handleFaceEnrollmentCaptureError = useCallback((captureError: unknown) => {
    setFaceEnrollmentError(
      captureError instanceof Error
        ? captureError.message
        : 'Não foi possível processar o rosto. Tente novamente.',
    );
  }, []);

  const handleFaceEnrollmentCapture = async (descriptor: number[]) => {
    const employee = employees.find((item) => item.id === faceEnrollmentEmployeeId);
    if (!supabase || !employee) {
      setFaceEnrollmentError('Selecione um funcionário ativo com conta vinculada.');
      return;
    }

    setSaving(true);
    setFaceEnrollmentError('');
    try {
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
      if (sessionError || !sessionData.session) {
        setErrorMessage(sessionError?.message || 'Sua sessão expirou. Entre novamente.');
        setFaceEnrollmentEmployeeId('');
        router.push('/login');
        return;
      }

      const response = await fetch('/api/faces/enroll', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sessionData.session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ employeeId: employee.id, descriptor }),
      });
      const result = await response.json() as { error?: string; success?: boolean; warning?: string };
      if (!response.ok || !result.success) {
        setFaceEnrollmentError(result.error || 'Não foi possível salvar o cadastro facial.');
        return;
      }

      setFaceEnrolledEmployeeIds((current) => {
        const next = new Set(current);
        next.add(employee.id);
        return next;
      });
      setFaceEnrollmentResult({
        message: `Cadastro facial de ${employee.name} salvo. Nenhuma foto foi enviada ou armazenada.`,
        warning: result.warning,
      });
    } catch {
      setFaceEnrollmentError('Não foi possível confirmar se o cadastro facial foi salvo. Atualize a página e confira a situação do funcionário antes de tentar novamente.');
    } finally {
      setSaving(false);
    }
  };

  const handleRemoveFaceTemplate = async (employee: Employee) => {
    if (!window.confirm(`Remover o cadastro facial de ${employee.name}?`)) return;
    if (!supabase) {
      setErrorMessage('Supabase não está configurado.');
      return;
    }

    const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
    if (sessionError || !sessionData.session) {
      setErrorMessage(sessionError?.message || 'Sua sessão expirou. Entre novamente.');
      router.push('/login');
      return;
    }

    setSaving(true);
    setErrorMessage('');
    setMessage('');
    try {
      const response = await fetch('/api/faces', {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${sessionData.session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ employeeId: employee.id }),
      });
      const result = await response.json() as { error?: string; success?: boolean; warning?: string };
      if (!response.ok || !result.success) {
        setErrorMessage(result.error || 'Não foi possível remover o cadastro facial.');
        return;
      }

      setFaceEnrolledEmployeeIds((current) => {
        const next = new Set(current);
        next.delete(employee.id);
        return next;
      });
      setMessage(`Cadastro facial de ${employee.name} removido.`);
      if (result.warning) setErrorMessage(result.warning);
    } catch {
      setErrorMessage('Não foi possível conectar ao servidor para remover o cadastro facial.');
    } finally {
      setSaving(false);
    }
  };

  const handleArchiveEmployee = async (employee: Employee) => {
    if (!supabase) {
      setErrorMessage('Supabase não está configurado.');
      return;
    }

    const isArchived = employee.status === 'Arquivado';
    const confirmed = window.confirm(
      isArchived
        ? `Restaurar ${employee.name}? O acesso ao sistema será reativado.`
        : `Arquivar ${employee.name}? O acesso será bloqueado, mas todas as marcações de ponto serão preservadas.`,
    );
    if (!confirmed) return;

    setSaving(true);
    setMessage('');
    setErrorMessage('');
    const { error } = await supabase.rpc(
      isArchived ? 'restore_employee' : 'archive_employee',
      { p_employee_id: employee.id },
    );

    if (error) {
      setErrorMessage(
        `Não foi possível ${isArchived ? 'restaurar' : 'arquivar'} o funcionário: ${error.message}`,
      );
      setSaving(false);
      return;
    }

    setEmployees((current) =>
      current.map((item) =>
        item.id === employee.id
          ? { ...item, status: isArchived ? 'Ativo' : 'Arquivado' }
          : item,
      ),
    );
    if (!isArchived) {
      setFaceEnrolledEmployeeIds((current) => {
        const next = new Set(current);
        next.delete(employee.id);
        return next;
      });
    }
    setMessage(
      isArchived
        ? `${employee.name} foi restaurado. O acesso ao sistema foi reativado.`
        : `${employee.name} foi arquivado. As marcações de ponto foram preservadas.`,
    );
    setSaving(false);
  };

  const handleDeleteEmployee = async (employee: Employee) => {
    const confirmed = window.confirm(
      `Excluir DEFINITIVAMENTE ${employee.name}? As marcações e a conta vinculada serão apagadas e não poderão ser recuperadas. Recibos e vales existentes permanecerão no histórico financeiro.`,
    );
    if (!confirmed) return;
    if (window.prompt(`Para confirmar, digite o nome do funcionário: ${employee.name}`) !== employee.name) {
      setMessage('Exclusão cancelada: o nome não corresponde.');
      return;
    }

    if (!supabase) {
      setErrorMessage('Supabase não está configurado.');
      return;
    }

    const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
    if (sessionError || !sessionData.session) {
      setErrorMessage(sessionError?.message || 'Sua sessão expirou. Entre novamente.');
      router.push('/login');
      return;
    }

    setSaving(true);
    setMessage('');
    setErrorMessage('');
    try {
      const response = await fetch(`/api/employees/${encodeURIComponent(employee.id)}`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${sessionData.session.access_token}`,
        },
      });
      const result = await response.json() as { error?: string; success?: boolean };
      if (!response.ok || !result.success) {
        setErrorMessage(result.error || 'Não foi possível excluir definitivamente o funcionário.');
        return;
      }

      setEmployees((current) => current.filter((item) => item.id !== employee.id));
      setAttendance((current) => current.filter((item) => item.employeeId !== employee.id));
      setReportEntries((current) => current.filter((item) => item.employeeId !== employee.id));
      setReportLoaded(false);
      setFaceEnrolledEmployeeIds((current) => {
        const next = new Set(current);
        next.delete(employee.id);
        return next;
      });
      setMessage(`${employee.name}, suas marcações e conta vinculada foram excluídos. Recibos e vales existentes permanecem no histórico financeiro.`);
    } catch (error) {
      setErrorMessage(
        error instanceof Error
          ? `Não foi possível excluir definitivamente o funcionário: ${error.message}`
          : 'Não foi possível excluir definitivamente o funcionário.',
      );
    } finally {
      setSaving(false);
    }
  };

  const handleLogout = async () => {
    if (supabase) {
      const { error } = await supabase.auth.signOut();
      if (error) {
        setErrorMessage(`Não foi possível encerrar a sessão: ${error.message}`);
        return;
      }
    }

    router.push('/login');
  };

  const cancelEmployeeEdit = () => {
    setEditingEmployee(null);
    setMessage('');
    setErrorMessage('');
  };

  const displayAttendanceStatus = (status: string) => {
    if (status === 'pending') return 'Pendente';
    if (status === 'confirmed') return 'Confirmado';
    if (status === 'rejected') return 'Rejeitado';
    return status;
  };

  const mapsUrl = (entry: AttendanceEntry) =>
    entry.latitude !== null && entry.longitude !== null
      ? `https://www.google.com/maps?q=${entry.latitude},${entry.longitude}`
      : null;

  const displayCoordinates = (entry: AttendanceEntry) =>
    entry.latitude !== null && entry.longitude !== null
      ? `${entry.latitude.toFixed(5)}, ${entry.longitude.toFixed(5)}${entry.accuracy !== null ? ` (±${Math.round(entry.accuracy)} m)` : ''}`
      : 'GPS não registrado';

  const dateLabel = new Date().toLocaleDateString('pt-BR', {
    timeZone: ATTENDANCE_TIME_ZONE,
    weekday: 'long',
    day: '2-digit',
    month: 'long',
    year: 'numeric',
  });

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand-box">
          <div className="brand-mark">
            <Image src="/anbelo-logo.png" alt="Logo Anbelo" width={34} height={36} priority />
          </div>
          <div className="brand-name">Anbelo</div>
        </div>

        <nav className="nav-menu">
          {isManager ? (
            <button
              className={`nav-link ${activeView === 'dashboard' ? 'active' : ''}`}
              onClick={() => setActiveView('dashboard')}
            >
              Dashboard
            </button>
          ) : null}
          <button
            className={`nav-link ${activeView === 'point' ? 'active' : ''}`}
            onClick={() => setActiveView('point')}
          >
            {isEmployee ? 'Meu ponto' : 'Registro de ponto'}
          </button>
          {isManager ? (
            <>
              <button
                className={`nav-link ${activeView === 'employees' ? 'active' : ''}`}
                onClick={() => setActiveView('employees')}
              >
                Funcionários
              </button>
              <button
                className={`nav-link ${activeView === 'approvals' ? 'active' : ''}`}
                onClick={() => {
                  setReviewMonth(localDate(new Date()).slice(0, 7));
                  setReviewDate('');
                  setSelectedReviewIds(new Set());
                  setActiveView('approvals');
                }}
              >
                Revisar marcações ({pendingAttendance.length})
              </button>
              {isAdmin ? (
                <button
                  className={`nav-link ${activeView === 'administrators' ? 'active' : ''}`}
                  onClick={() => setActiveView('administrators')}
                >
                  Administradores
                </button>
              ) : null}
              {isAdmin ? (
                <button className={`nav-link ${activeView === 'receipts' ? 'active' : ''}`}
                  onClick={() => { setReportLoaded(false); setActiveView('receipts'); }}>
                  Recibos e vales
                </button>
              ) : null}
              <button
                className={`nav-link ${activeView === 'reports' ? 'active' : ''}`}
                onClick={() => setActiveView('reports')}
              >
                Relatórios
              </button>
              <button
                className={`nav-link ${activeView === 'alerts' ? 'active' : ''}`}
                onClick={() => setActiveView('alerts')}
              >
                Jornadas para Revisar ({actionableIncompleteShiftAlerts.length})
              </button>
            </>
          ) : null}
        </nav>

        <div className="side-card">
          <h4>{isEmployee ? 'Registros hoje' : 'Equipe presente hoje'}</h4>
          <strong>{isEmployee ? attendance.filter((entry) => entry.date === localDate(new Date()) && entry.status !== 'rejected').length : todayLoadError ? '—' : stats.activeTeam}</strong>
          <div className="subtle">{dateLabel}</div>
        </div>
      </aside>

      <main className="main-panel">
        <header className="topbar">
          <div>
            <h1>{activeView === 'dashboard' ? 'Dashboard' : activeView === 'point' ? isEmployee ? 'Meu ponto' : 'Registro de ponto' : activeView === 'employees' ? 'Funcionários' : activeView === 'administrators' ? 'Administradores' : activeView === 'approvals' ? 'Revisar marcações' : activeView === 'alerts' ? 'Jornadas para Revisar' : activeView === 'receipts' ? 'Recibos e vales' : 'Relatórios'}</h1>
            <div className="subtle">Sistema de controle de ponto</div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div className="user-pill">{userEmail}</div>
            <button type="button" className="btn secondary" onClick={handleLogout}>Sair</button>
          </div>
        </header>

        <NetworkStatusBanner />

        {errorMessage ? (
          <div ref={employeeFeedbackRef} className="panel" role="alert" style={{ marginBottom: 18, borderColor: '#d95a5a', color: '#a63232' }}>
            {errorMessage}
          </div>
        ) : null}
        {todayLoadError && isManager ? (
          <div className="panel" role="alert" style={{ marginBottom: 18, borderColor: '#d95a5a', color: '#a63232' }}>
            {todayLoadError} Atualize a página para tentar novamente.
          </div>
        ) : null}
        {employeeSessionConflict && isEmployee ? (
          <div className="panel" role="alert" style={{ marginBottom: 18, borderColor: '#d95a5a', color: '#a63232' }}>
            Há uma saída registrada, mas a jornada ainda está aberta. Peça ao administrador para revisar as marcações.
          </div>
        ) : null}
        {message ? (
          <div ref={employeeFeedbackRef} className="panel" role="status" style={{ marginBottom: 18, borderColor: '#1ea67a', color: '#147653' }}>
            {message}
          </div>
        ) : null}
        {loading ? <div className="panel" role="status">Carregando dados do Supabase...</div> : null}

        {isAdmin && activeView === 'receipts' && !loading ? (
          <EmployeeReceipts companyId={companyId} employees={employees} />
        ) : null}

        {isEmployee ? (
          <div className="panel employee-overtime-panel">
            <div className="employee-overtime-heading">
              <h3>{isDailyWorker ? 'Horas trabalhadas pendentes' : 'Horas extras pendentes'}</h3>
              <span>
                {isDailyWorker ? workedPeriod
                  ? `${workedPeriod.from.split('-').reverse().join('/')} a ${workedPeriod.to.split('-').reverse().join('/')}`
                  : 'Todas as datas' : new Intl.DateTimeFormat('pt-BR', {
                    month: 'long',
                    year: 'numeric',
                    timeZone: ATTENDANCE_TIME_ZONE,
                  }).format(new Date(`${selectedOvertimeMonth}-01T12:00:00Z`))}
              </span>
            </div>
            {overtimeLoadError || employeeHoursError || pendingHours.error || (!loading && !employeeId) || (!isDailyWorker && overtimeCalculation.error) ? (
              <p role="alert" className="employee-overtime-error">{overtimeLoadError || employeeHoursError || pendingHours.error ||
                (!loading && !employeeId ? 'Não foi possível identificar seu cadastro de funcionário.' : overtimeCalculation.error)}</p>
            ) : !employeeHoursData ? (
              <p>Consultando horas pendentes...</p>
            ) : (
              <>
                <strong className="employee-overtime-total">
                  {loading ? 'Carregando...' : formatOvertimeMinutes(isDailyWorker ? displayedWorkedHours.totalMinutes : totalMonthlyOvertimeMinutes)}
                </strong>
                {!isDailyWorker ? (
                  <div className="employee-hours-filter">
                    <div className="field">
                      <label htmlFor="overtime-month">Consultar horas extras do mês</label>
                      <input
                        id="overtime-month"
                        type="month"
                        value={selectedOvertimeMonth}
                        max={localDate(new Date()).slice(0, 7)}
                        disabled={loading}
                        onChange={(event) => {
                          const month = event.target.value;
                          if (month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month) &&
                            month <= localDate(new Date()).slice(0, 7)) {
                            setSelectedOvertimeMonth(month);
                          }
                        }}
                      />
                    </div>
                    <p className="subtle">
                      Selecione um mês para consultar as horas ainda pendentes. As marcações são preservadas.
                    </p>
                  </div>
                ) : null}
                {isDailyWorker ? (
                  <form className="employee-hours-filter" onSubmit={(event) => {
                    event.preventDefault();
                    try {
                      filterWorkedDays(workedHours.days, workedFrom, workedTo);
                      setWorkedPeriod({ from: workedFrom, to: workedTo });
                      setWorkedPeriodError('');
                    } catch (error) {
                      setWorkedPeriodError(error instanceof Error ? error.message : 'Informe um período válido.');
                    }
                  }}>
                    <div className="form-grid">
                      <div className="field">
                        <label htmlFor="worked-from">Data inicial</label>
                        <input id="worked-from" type="date" required value={workedFrom}
                          onChange={(event) => setWorkedFrom(event.target.value)} />
                      </div>
                      <div className="field">
                        <label htmlFor="worked-to">Data final</label>
                        <input id="worked-to" type="date" required value={workedTo}
                          onChange={(event) => setWorkedTo(event.target.value)} />
                      </div>
                    </div>
                    {workedPeriodError ? <p className="employee-overtime-error" role="alert">{workedPeriodError}</p> : null}
                    <div className="employee-hours-filter-actions">
                      <button type="submit" className="btn primary" disabled={loading}>Consultar período</button>
                      <button type="button" className="btn secondary" onClick={() => {
                        setWorkedFrom('');
                        setWorkedTo('');
                        setWorkedPeriod(null);
                        setWorkedPeriodError('');
                      }}>Mostrar todas as horas pendentes</button>
                    </div>
                    <p className="subtle">A consulta não apaga horas nem registra pagamento ou fechamento.</p>
                  </form>
                ) : null}
                {isDailyWorker && !loading ? (
                  <EmployeeHourlyEstimate
                    totalMinutes={displayedWorkedHours.totalMinutes}
                    hourlyRate={employeeHourlyRate}
                    onHourlyRateChange={setEmployeeHourlyRate}
                  />
                ) : null}
                {!loading && (isDailyWorker ? displayedWorkedHours.days : monthlyOvertime?.days || []).length > 0 ? (
                  <div className="employee-overtime-days">
                    <h4>{isDailyWorker ? 'Horas pendentes por data trabalhada' : 'Horas extras pendentes por data trabalhada'}</h4>
                    <ul>
                      {(isDailyWorker ? displayedWorkedHours.days : monthlyOvertime?.days || []).map((day) => (
                        <li key={day.date}>
                          <time dateTime={day.date}>{day.date.split('-').reverse().join('/')}</time>
                          <strong>{formatOvertimeMinutes(day.minutes)}</strong>
                        </li>
                      ))}
                    </ul>
                    <p>O total inclui marcações pendentes de revisão.</p>
                    {isDailyWorker ? <p>Para diaristas, são somadas todas as horas trabalhadas, descontando o intervalo.</p> : null}
                  </div>
                ) : !loading && isDailyWorker && workedPeriod ? <p className="subtle">Nenhuma hora trabalhada em jornadas completas no período.</p> : null}
                {isDailyWorker ? <p className="subtle employee-hours-note">
                  As horas são distribuídas pelas datas em que foram trabalhadas, inclusive em jornadas que passam da meia-noite. Marcações pendentes são incluídas; rejeitadas não.
                </p> : null}
                {!loading && workedHours.incomplete > 0 ? (
                  <p className="employee-overtime-error">Há marcações incompletas ou inconsistentes que não foram somadas. Solicite a revisão ao administrador.</p>
                ) : null}
                {!loading && workedHours.inProgress ? (
                  <p className="subtle">A jornada em andamento será somada após a saída final.</p>
                ) : null}
              </>
            )}
          </div>
        ) : null}

        {isManager && activeView === 'dashboard' && (
          <>
            <div className="stats-grid">
              <button type="button" className="stat-card stat-card-button primary" onClick={() => setPeopleDialog('collaborators')} disabled={loading}>
                <div className="stat-label">Colaboradores</div>
                <div className="stat-value">{stats.employees}</div>
              </button>
              <button type="button" className="stat-card stat-card-button success" onClick={() => setPeopleDialog('present')} disabled={loading || Boolean(todayLoadError)}>
                <div className="stat-label">Presentes hoje</div>
                <div className="stat-value">{todayLoadError ? '—' : stats.present}</div>
              </button>
              <button type="button" className="stat-card stat-card-button warning" onClick={() => setPeopleDialog('late')} disabled={loading || Boolean(todayLoadError)}>
                <div className="stat-label">Atrasos</div>
                <div className="stat-value">{todayLoadError ? '—' : stats.late}</div>
              </button>
              <button type="button" className="stat-card stat-card-button danger" onClick={() => setPeopleDialog('missing')} disabled={loading || Boolean(todayLoadError)}>
                <div className="stat-label">Faltas</div>
                <div className="stat-value">{todayLoadError ? '—' : stats.missing}</div>
              </button>
              <div className="stat-card primary">
                <div className="stat-label">Marcações no mês</div>
                <div className="stat-value">{stats.monthlyEntries}</div>
              </div>
            </div>

            <dialog ref={peopleDialogRef} className="people-dialog" aria-labelledby="people-dialog-title" onClose={() => setPeopleDialog(null)}>
              <div className="people-dialog-heading">
                <h3 id="people-dialog-title">
                  {peopleDialog === 'collaborators' ? 'Colaboradores' : peopleDialog === 'present' ? 'Presentes hoje' : peopleDialog === 'missing' ? 'Faltas hoje' : 'Atrasos hoje'}
                </h3>
                <button type="button" className="btn secondary compact" onClick={() => peopleDialogRef.current?.close()}>Fechar</button>
              </div>
              {peopleDialog === 'collaborators' ? (
                stats.people.collaborators.length ? <ul>{stats.people.collaborators.map((person) => <li key={person.id}>{person.name}</li>)}</ul> : <p>Nenhum colaborador cadastrado.</p>
              ) : peopleDialog === 'present' ? (
                stats.people.present.length ? <ul>{stats.people.present.map((person) => <li key={person.id}><strong>{person.name}</strong><span>Entrada: {person.entryTime}</span></li>)}</ul> : <p>Nenhuma entrada registrada hoje.</p>
              ) : peopleDialog === 'late' ? (
                stats.people.late.length ? <ul>{stats.people.late.map((person) => <li key={person.id}><strong>{person.name}</strong><span>Entrada: {person.entryTime} · Prevista: {person.scheduledStart}</span></li>)}</ul> : <p>Nenhum atraso registrado hoje.</p>
              ) : peopleDialog === 'missing' ? (
                stats.people.missing.length ? <ul>{stats.people.missing.map((person) => <li key={person.id}>{person.name}</li>)}</ul> : <p>Todos os colaboradores têm uma entrada registrada hoje.</p>
              ) : null}
              {peopleDialog === 'present' || peopleDialog === 'late' ? <p className="subtle">Inclui marcações pendentes; rejeitadas não são consideradas.</p> : null}
              {peopleDialog === 'missing' ? <p className="subtle">Colaboradores sem entrada válida registrada hoje. Isso não confirma uma falta: confira a jornada, férias, licenças e possíveis justificativas.</p> : null}
            </dialog>

            <div className="content-grid">
              <div className="panel">
                <h3>Últimos registros</h3>
                <div className="list">
                  {attendance.slice(0, 4).map((item) => (
                    <div key={item.id} className="row-item">
                      <div>
                        <strong>{item.employeeName}</strong><br />
                        <span className="subtle">{item.location} • {item.date} {item.time}</span>
                      </div>
                      <span className={`tag ${item.type === 'entrada' ? 'success' : item.type === 'saida' ? 'warning' : 'neutral'}`}>
                        {displayEventType(item.type)}
                      </span>
                    </div>
                  ))}
                  {!loading && attendance.length === 0 ? <div className="empty">Nenhuma marcação registrada ainda.</div> : null}
                </div>
              </div>

              <div className="panel">
                <h3>Resumo operacional</h3>
                <div className="summary-grid">
                  <div className="mini-box">
                    <span className="subtle">Equipe ativa</span>
                    <strong>{todayLoadError ? '—' : stats.activeTeam}</strong>
                  </div>
                  <div className="mini-box">
                    <span className="subtle">Departamentos</span>
                    <strong>{stats.departmentCount}</strong>
                  </div>
                  <div className="mini-box">
                    <span className="subtle">Marcações hoje</span>
                    <strong>{attendance.filter((item) => item.date === localDate(new Date())).length}</strong>
                  </div>
                </div>
              </div>
            </div>
          </>
        )}

        {activeView === 'point' && (
          <div className="content-grid attendance-management-grid">
            <div className="panel">
              {!isEmployee ? <h3>Registrar ponto</h3> : null}
              {isEmployee ? (
                <div className="subtle">
                  <p>
                    O horário será registrado pelo servidor no momento da marcação, no fuso de Mato Grosso do Sul. O registro não pode ser editado e ficará pendente de revisão.
                  </p>
                  <p>
                    O navegador solicitará sua localização apenas ao registrar o ponto. Não há rastreamento em segundo plano; sem permissão de GPS, a marcação não será enviada.
                  </p>
                  <p>
                    O login facial pela câmera do celular continua disponível. Esta tela registra o ponto pela sua sessão autenticada e envia a localização GPS para revisão.
                  </p>
                </div>
              ) : null}
              <form onSubmit={handleAttendanceSubmit}>
                <div className="form-grid">
                  {isEmployee ? (
                    <>
                      <div className="field full">
                        <label>Funcionário</label>
                        <input value={employees[0]?.name || ''} readOnly placeholder="Cadastro ainda não vinculado" />
                      </div>
                      <div className="field full">
                        <label>Situação da jornada</label>
                        <input
                          value={employeeWorkState === 'not_started'
                            ? 'Jornada não iniciada'
                            : employeeWorkState === 'closed'
                              ? 'Jornada encerrada'
                              : employeeWorkState === 'on_break'
                                ? 'Em intervalo'
                                : 'Jornada em andamento'}
                          readOnly
                        />
                      </div>
                      <div className="field full">
                        <label>Última marcação</label>
                        <input
                          value={lastEmployeePunch
                            ? `${displayPunchType(lastEmployeePunch.type)} — ${localDate(new Date(lastEmployeePunch.recordedAt))} ${localTime(new Date(lastEmployeePunch.recordedAt))}`
                            : 'Nenhuma marcação registrada'}
                          readOnly
                        />
                      </div>
                      {employeeWorkState === 'working' ? (
                        <fieldset className="field full">
                          <legend>Escolha a marcação</legend>
                          <label>
                            <input
                              type="radio"
                              name="employeePunchEvent"
                              checked={!employeeStartsNewShift && employeePunchEvent === 'saida_almoco'}
                              onChange={() => {
                                setEmployeeStartsNewShift(false);
                                setEmployeePunchEvent('saida_almoco');
                              }}
                            />
                            {' '}Registrar intervalo
                          </label>
                          <label style={{ marginLeft: 18 }}>
                            <input
                              type="radio"
                              name="employeePunchEvent"
                              checked={!employeeStartsNewShift && employeePunchEvent === 'saida'}
                              onChange={() => {
                                setEmployeeStartsNewShift(false);
                                setEmployeePunchEvent('saida');
                              }}
                            />
                            {' '}Encerrar jornada
                          </label>
                        </fieldset>
                      ) : null}
                      {employeeWorkState === 'on_break' ? (
                        <div className="field full">
                          <label>Próxima marcação</label>
                          <input value="Retorno do intervalo" readOnly />
                        </div>
                      ) : null}
                      {employeeWorkState === 'working' || employeeWorkState === 'on_break' || employeeOpenSessionIsNewDay ? (
                        <div className="field full">
                          <label>
                            <input
                              type="checkbox"
                              checked={employeeStartsNewShift}
                              onChange={(event) => setEmployeeStartsNewShift(event.target.checked)}
                            />
                            {' '}Iniciar nova jornada porque faltam marcações anteriores
                          </label>
                          {employeeStartsNewShift ? (
                            <p>
                              {employeeOpenSessionIsNewDay
                                ? 'A entrada inicia uma nova jornada nesta data. A jornada anterior ficará pendente de revisão do administrador.'
                                : 'A jornada anterior ficará incompleta para revisão. Não serão criados horários de saída.'}
                            </p>
                          ) : employeeOpenSessionIsNewDay ? (
                            <p>
                              A jornada ainda pode continuar após a virada do dia. Registre a saída normalmente; só marque esta opção se for iniciar outra jornada.
                            </p>
                          ) : null}
                        </div>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <div className="field">
                        <label htmlFor="employeeId">Funcionário</label>
                        <select
                          id="employeeId"
                          name="employeeId"
                          value={manualAttendanceEmployeeId}
                          onChange={(event) => setManualAttendanceEmployeeId(event.target.value)}
                          required
                        >
                          <option value="">Selecione</option>
                          {employees.filter((employee) => employee.status !== 'Arquivado').map((employee) => (
                            <option key={employee.id} value={employee.id}>{employee.name}</option>
                          ))}
                        </select>
                      </div>

                      <div className="field">
                        <label htmlFor="type">Tipo</label>
                        <select id="type" name="type" defaultValue="entrada">
                          <option value="entrada">Entrada</option>
                          <option value="saida_almoco">Saída almoço</option>
                          <option value="retorno_almoco">Retorno almoço</option>
                          <option value="saida">Saída</option>
                        </select>
                      </div>

                      <div className="field">
                        <label htmlFor="date">Data</label>
                        <input
                          id="date"
                          name="date"
                          type="date"
                          value={manualAttendanceDate}
                          onChange={(event) => setManualAttendanceDate(event.target.value)}
                          required
                        />
                      </div>

                      <div className="field">
                        <label htmlFor="time">Hora (Mato Grosso do Sul)</label>
                        <input id="time" name="time" type="time" defaultValue={localTime(new Date())} required />
                      </div>
                    </>
                  )}

                  <div className="field full">
                    <label htmlFor="location">Local</label>
                    <input id="location" name="location" type="text" placeholder="Ex.: Matriz / Obra / Site externo" />
                  </div>

                  <div className="field full">
                    <label htmlFor="notes">Observações</label>
                    <textarea id="notes" name="notes" placeholder="Detalhes da marcação, contingência ou justificativa"></textarea>
                  </div>
                </div>

                <div style={{ marginTop: 16, display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  {isEmployee ? (
                    <button
                      type="submit"
                      className="btn primary"
                      disabled={saving || loading || employees.length === 0 || !nextEmployeeEvent || Boolean(overtimeLoadError) || employeeSessionConflict}
                    >
                      {saving
                        ? 'Registrando...'
                        : `Registrar ${displayEventType(effectiveEmployeePunchEvent).toLowerCase()}`}
                    </button>
                  ) : (
                    <>
                      <button
                        type="submit"
                        className="btn primary"
                        disabled={saving || loading || employees.length === 0}
                      >
                        {saving ? 'Salvando...' : 'Salvar marcação'}
                      </button>
                      <button
                        type="button"
                        className="btn secondary"
                        onClick={(event) => {
                          const form = event.currentTarget.form;
                          if (form) clearManualAttendanceInputs(form);
                        }}
                      >
                        Limpar outros campos
                      </button>
                    </>
                  )}
                </div>
                {!loading && employees.length === 0 ? (
                  <div className="empty">
                    {isEmployee
                      ? 'Sua conta ainda não está vinculada a um cadastro ativo de funcionário. Peça ao administrador para vincular seu usuário.'
                      : 'Cadastre um funcionário antes de registrar o ponto.'}
                  </div>
                ) : null}
              </form>
            </div>

            <div className="panel">
              <h3>Últimas marcações</h3>
              <div className="table-wrap employees-table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Funcionário</th>
                      <th>Data</th>
                      <th>Tipo</th>
                      <th>Hora</th>
                      <th>Status</th>
                      <th>Localização GPS</th>
                    </tr>
                  </thead>
                  <tbody>
                    {attendance.slice(0, 6).map((entry) => (
                      <tr key={entry.id}>
                        <td>{entry.employeeName}</td>
                        <td>{entry.date}</td>
                        <td>{displayEventType(entry.type)}</td>
                        <td>{entry.time}</td>
                        <td>{displayAttendanceStatus(entry.status)}</td>
                        <td>
                          {mapsUrl(entry) ? (
                            <a href={mapsUrl(entry) || undefined} target="_blank" rel="noreferrer">
                              {displayCoordinates(entry)}
                            </a>
                          ) : displayCoordinates(entry)}
                        </td>
                      </tr>
                    ))}
                    {!loading && attendance.length === 0 ? (
                      <tr><td colSpan={6} className="empty">Nenhuma marcação encontrada.</td></tr>
                    ) : null}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {isManager && activeView === 'employees' && (
          <div className="content-grid employee-management-grid">
            <div className="panel" ref={employeeFormPanelRef}>
              <h3>{editingEmployee ? `Editar funcionário: ${editingEmployee.name}` : 'Cadastro de funcionário'}</h3>
              <form key={editingEmployee?.id || 'new-employee'} onSubmit={handleEmployeeSubmit}>
                <div className="form-grid">
                  <div className="field">
                    <label htmlFor="name">Nome</label>
                    <input id="name" name="name" type="text" defaultValue={editingEmployee?.name || ''} required />
                  </div>

                  <div className="field">
                    <label htmlFor="cpf">CPF</label>
                    <input
                      id="cpf"
                      name="cpf"
                      type="text"
                      inputMode="numeric"
                      defaultValue={displayCpf(editingEmployee?.cpf || '')}
                      placeholder="000.000.000-00"
                      onChange={(event) => {
                        const input = event.currentTarget;
                        const position = input.selectionStart ?? input.value.length;
                        const cursor = formatCpfInput(input.value.slice(0, position)).length;
                        input.value = formatCpfInput(input.value);
                        input.setSelectionRange(cursor, cursor);
                      }}
                      onKeyDown={(event) => {
                        const input = event.currentTarget;
                        const start = input.selectionStart;
                        const end = input.selectionEnd;
                        if (start === null || start !== end) return;
                        const backward = event.key === 'Backspace';
                        const forward = event.key === 'Delete';
                        const separator = backward ? start - 1 : start;
                        if ((!backward && !forward) || !/[.\-]/.test(input.value[separator] || '')) return;
                        event.preventDefault();
                        const digitIndex = backward ? separator - 1 : separator + 1;
                        if (digitIndex < 0 || digitIndex >= input.value.length) return;
                        const next = input.value.slice(0, digitIndex) + input.value.slice(digitIndex + 1);
                        const cursor = formatCpfInput(next.slice(0, digitIndex)).length;
                        input.value = formatCpfInput(next);
                        input.setSelectionRange(cursor, cursor);
                      }}
                      required
                    />
                  </div>

                  <div className="field">
                    <label htmlFor="department">Departamento</label>
                    <input id="department" name="department" type="text" defaultValue={editingEmployee?.department || ''} required />
                  </div>

                  <div className="field">
                    <label htmlFor="role">Cargo</label>
                    <input id="role" name="role" type="text" defaultValue={editingEmployee?.role || ''} required />
                  </div>

                  <div className="field full">
                    <label htmlFor="modalidade">Modalidade de trabalho</label>
                    <select id="modalidade" name="modalidade" defaultValue={editingEmployee?.modalidade || 'mensalista'}>
                      <option value="mensalista">Mensalista — horas extras do mês</option>
                      <option value="diarista">Diarista — horas extras de todo o período trabalhado</option>
                    </select>
                  </div>

                  <div className="field full">
                    <label>Jornada normal do funcionário</label>
                    <p className="subtle" style={{ margin: '0 0 8px' }}>
                      Configure os quatro horários. Em dias úteis, as horas extras são calculadas pelo tempo trabalhado além da duração da jornada normal.
                    </p>
                    <div className="form-grid">
                      <div className="field">
                        <label htmlFor="workStart">Entrada</label>
                        <input id="workStart" name="workStart" type="time" defaultValue={scheduleDefaults.start} />
                      </div>
                      <div className="field">
                        <label htmlFor="lunchStart">Saída para almoço</label>
                        <input id="lunchStart" name="lunchStart" type="time" defaultValue={scheduleDefaults.lunchStart} />
                      </div>
                      <div className="field">
                        <label htmlFor="lunchEnd">Retorno do almoço</label>
                        <input id="lunchEnd" name="lunchEnd" type="time" defaultValue={scheduleDefaults.lunchEnd} />
                      </div>
                      <div className="field">
                        <label htmlFor="workEnd">Saída normal</label>
                        <input id="workEnd" name="workEnd" type="time" defaultValue={scheduleDefaults.end} />
                      </div>
                    </div>
                    <label className="field full" style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                      <input
                        type="checkbox"
                        name="flexibleSchedule"
                        defaultChecked={Boolean(editingEmployee && /flex/i.test(editingEmployee.shift))}
                        style={{ width: 18, height: 18 }}
                      />
                      Jornada flexível (referência de 9 horas por jornada em dias úteis)
                    </label>
                  </div>

                  <label className="field full" style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                    <input
                      type="checkbox"
                      name="saturdayUntilNoon"
                      defaultChecked={editingEmployee?.saturdayUntilNoon || false}
                      style={{ width: 18, height: 18 }}
                    />
                    Trabalha aos sábados até 12h (sábado até meio-dia é jornada normal)
                  </label>

                    <div className="field">
                    <label htmlFor="status">Situação</label>
                      <select
                        id="status"
                        name="status"
                        defaultValue={editingEmployee?.status || 'Ativo'}
                      >
                        {editingEmployee?.status === 'Arquivado' ? (
                          <option value="Arquivado">Arquivado</option>
                        ) : (
                          <>
                            <option value="Ativo">Ativo</option>
                            <option value="Férias">Férias</option>
                            <option value="Licença">Licença</option>
                          </>
                        )}
                      </select>
                    </div>

                  {!editingEmployee ? (
                    <>
                      <div className="field">
                        <label htmlFor="accountEmail">E-mail do funcionário</label>
                        <input
                          id="accountEmail"
                          name="accountEmail"
                          type="email"
                          autoComplete="email"
                          placeholder="Usado para criar a conta do sistema"
                          required
                        />
                      </div>
                      <div className="field">
                        <label htmlFor="accountPassword">Senha inicial de acesso</label>
                        <PasswordInput
                          id="accountPassword"
                          name="accountPassword"
                          autoComplete="new-password"
                          minLength={8}
                          maxLength={72}
                          placeholder="Mínimo de 8 caracteres"
                          required
                        />
                      </div>
                    </>
                  ) : null}
                </div>
                {!editingEmployee ? (
                  <p className="subtle" style={{ marginTop: 10 }}>
                    A conta será criada e vinculada automaticamente. O e-mail é usado internamente; o funcionário entra com nome e senha.
                  </p>
                ) : null}

                <div style={{ marginTop: 16, display: 'flex', gap: 10 }}>
                  <button type="submit" className="btn primary" disabled={saving || loading}>
                    {saving ? 'Salvando...' : editingEmployee ? 'Salvar alterações' : 'Adicionar funcionário'}
                  </button>
                  {editingEmployee ? (
                    <button type="button" className="btn secondary" onClick={cancelEmployeeEdit} disabled={saving}>
                      Cancelar edição
                    </button>
                  ) : (
                    <button type="reset" className="btn secondary">Limpar</button>
                  )}
                </div>
              </form>
            </div>

            <div className="panel">
              <h3>Funcionários cadastrados</h3>
              <div className="table-wrap employees-table-wrap employee-management-table">
                <table>
                  <thead>
                    <tr>
                      <th>Funcionário</th>
                      <th>Dept. / CPF</th>
                      <th>Jornada</th>
                      <th>Situação / Conta</th>
                      <th>Ações</th>
                    </tr>
                  </thead>
                  <tbody>
                    {employees.map((employee) => (
                      <tr key={employee.id}>
                        <td data-label="Funcionário">
                          <span>{employee.name}</span>
                          <span>Código: {employee.registrationCode}</span>
                        </td>
                        <td data-label="Dept. / CPF">
                          <span>{employee.department}</span>
                          <span>{displayCpf(employee.cpf)}</span>
                        </td>
                        <td data-label="Jornada">
                          {displayShift(employee.shift)}
                          {employee.saturdayUntilNoon ? ' · Sáb até 12h' : ''}
                        </td>
                        <td data-label="Situação / Conta">
                          <span>{employee.status}</span>
                          <span>Conta: {employee.status === 'Arquivado'
                            ? employee.hasLogin ? 'Bloqueada' : 'Arquivada'
                            : employee.hasLogin ? 'Vinculada' : 'Sem conta'}</span>
                        </td>
                        <td data-label="Ações">
                          <details className="employee-action-menu">
                          <summary className="btn secondary" aria-label={`Ações de ${employee.name}`}>Ações</summary>
                          <div className="employee-actions">
                            {employee.status === 'Ativo' ? (
                              <>
                                <button
                                  type="button"
                                  className="btn secondary compact"
                                  onClick={() => {
                                    setFaceEnrollmentEmployeeId(employee.id);
                                    setFaceEnrollmentError('');
                                    setFaceEnrollmentResult(null);
                                    setFaceCameraUnavailable(false);
                                    setErrorMessage('');
                                    setMessage('');
                                  }}
                                  disabled={saving || !employee.hasLogin}
                                  title={!employee.hasLogin ? 'Vincule uma conta ao funcionário antes do cadastro facial.' : 'Cadastrar ou atualizar o rosto'}
                                >
                                  {faceEnrolledEmployeeIds.has(employee.id) ? 'Atualizar rosto' : 'Cadastrar rosto'}
                                </button>
                                {faceEnrolledEmployeeIds.has(employee.id) ? (
                                  <button
                                    type="button"
                                    className="btn secondary compact"
                                    onClick={() => void handleRemoveFaceTemplate(employee)}
                                    disabled={saving}
                                  >
                                    Remover rosto
                                  </button>
                                ) : null}
                              </>
                            ) : null}
                            <button
                              type="button"
                              className="btn secondary compact"
                              title="Editar funcionário"
                              aria-label={`Editar ${employee.name}`}
                              onClick={() => {
                                setEditingEmployee(employee);
                                employeeFormPanelRef.current?.scrollIntoView({ block: 'start', inline: 'nearest' });
                                setErrorMessage('');
                                setMessage('');
                              }}
                            >
                              Editar
                            </button>
                            {employee.status === 'Arquivado' ? (
                              <button
                                type="button"
                                className="btn primary compact"
                                onClick={() => handleArchiveEmployee(employee)}
                                disabled={saving}
                              >
                                {saving ? 'Restaurando...' : 'Restaurar'}
                              </button>
                            ) : (
                              <>
                            {employee.hasLogin ? (
                              resettingPasswordEmployeeId === employee.id ? (
                                <form ref={employeeActionFormRef} onSubmit={handleResetEmployeePassword} className="employee-action-form">
                                  <input type="hidden" name="employeeId" value={employee.id} />
                                  <label htmlFor={`newPassword-${employee.id}`}>Nova senha temporária</label>
                                  <PasswordInput
                                    id={`newPassword-${employee.id}`}
                                    name="password"
                                    autoComplete="new-password"
                                    minLength={8}
                                    maxLength={72}
                                    required
                                  />
                                  <label htmlFor={`confirmPassword-${employee.id}`}>Confirme a senha</label>
                                  <PasswordInput
                                    id={`confirmPassword-${employee.id}`}
                                    name="passwordConfirmation"
                                    autoComplete="new-password"
                                    minLength={8}
                                    maxLength={72}
                                    required
                                  />
                                  <button type="submit" className="btn primary compact" disabled={saving}>
                                    {saving ? 'Redefinindo...' : 'Salvar senha'}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn secondary compact"
                                    disabled={saving}
                                    onClick={() => setResettingPasswordEmployeeId('')}
                                  >
                                    Cancelar
                                  </button>
                                </form>
                              ) : (
                                <button
                                  type="button"
                                  className="btn secondary compact"
                                  onClick={() => {
                                    setLinkingEmployeeId('');
                                    setResettingPasswordEmployeeId(employee.id);
                                    setErrorMessage('');
                                    setMessage('');
                                  }}
                                >
                                  Senha
                                </button>
                              )
                            ) : (
                              linkingEmployeeId === employee.id ? (
                                <form ref={employeeActionFormRef} onSubmit={handleLinkEmployeeAccount} className="employee-action-form">
                                  <input type="hidden" name="employeeId" value={employee.id} />
                                  <label htmlFor={`accountEmail-${employee.id}`}>E-mail criado no Supabase Auth</label>
                                  <input
                                    id={`accountEmail-${employee.id}`}
                                    name="accountEmail"
                                    type="email"
                                    placeholder="funcionario@empresa.com"
                                    required
                                  />
                                  <button type="submit" className="btn primary compact" disabled={saving}>
                                    {saving ? 'Vinculando...' : 'Vincular conta'}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn secondary compact"
                                    disabled={saving}
                                    onClick={() => setLinkingEmployeeId('')}
                                  >
                                    Cancelar
                                  </button>
                                </form>
                              ) : (
                                <button
                                  type="button"
                                  className="btn secondary compact"
                                  onClick={() => {
                                    setResettingPasswordEmployeeId('');
                                    setLinkingEmployeeId(employee.id);
                                    setErrorMessage('');
                                    setMessage('');
                                  }}
                                >
                                  Vincular
                                </button>
                              )
                            )}
                            <button
                              type="button"
                              className="btn secondary compact"
                              title="Arquivar funcionário e preservar marcações"
                              onClick={() => handleArchiveEmployee(employee)}
                              disabled={saving}
                            >
                              Arquivar
                            </button>
                              </>
                            )}
                           <button
                             type="button"
                             className="btn secondary compact"
                             onClick={() => void handleDeleteEmployee(employee)}
                             disabled={saving}
                             aria-label={`Excluir definitivamente ${employee.name}`}
                           >
                             Excluir
                           </button>
                          </div>
                          </details>
                        </td>
                      </tr>
                    ))}
                    {!loading && employees.length === 0 ? (
                      <tr><td colSpan={5} className="empty">Nenhum funcionário cadastrado.</td></tr>
                    ) : null}
                  </tbody>
                </table>
              </div>
            </div>
            {faceEnrollmentEmployeeId ? (
              <div
                role="dialog"
                aria-modal="true"
                aria-labelledby="face-enrollment-title"
                style={{
                  position: 'fixed',
                  inset: 0,
                  zIndex: 1000,
                  display: 'grid',
                  placeItems: 'center',
                  padding: 20,
                  background: 'rgba(16, 24, 40, 0.62)',
                }}
              >
                <div className="panel" style={{ width: '100%', maxWidth: 520, maxHeight: '90vh', overflowY: 'auto' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                    <h3 id="face-enrollment-title" style={{ margin: 0 }}>
                      Cadastrar rosto de {employees.find((employee) => employee.id === faceEnrollmentEmployeeId)?.name}
                    </h3>
                    <button
                      type="button"
                      className="btn secondary compact"
                      onClick={() => setFaceEnrollmentEmployeeId('')}
                      disabled={saving}
                    >
                      Fechar
                    </button>
                  </div>
                  {faceEnrollmentResult ? (
                    <>
                      <p role="status" style={{ color: '#147653' }}>{faceEnrollmentResult.message}</p>
                      {faceEnrollmentResult.warning ? <p role="alert" style={{ color: '#a63232' }}>{faceEnrollmentResult.warning}</p> : null}
                    </>
                  ) : (
                    <>
                      <p className="subtle">
                        Faça o cadastro somente após obter o consentimento escrito do funcionário. A imagem é processada neste aparelho; somente o modelo facial criptografado é enviado e armazenado.
                      </p>
                      {!faceCameraUnavailable ? (
                        <FaceCamera
                          buttonText={saving ? 'Salvando...' : 'Salvar cadastro facial'}
                          disabled={saving}
                          onCameraError={handleFaceEnrollmentCameraError}
                          onCapture={handleFaceEnrollmentCapture}
                          onCaptureError={handleFaceEnrollmentCaptureError}
                        />
                      ) : null}
                      {faceEnrollmentError ? (
                        <div ref={faceEnrollmentErrorRef} role="alert" style={{ marginTop: 14, color: '#a63232' }}>
                          {faceEnrollmentError}
                        </div>
                      ) : null}
                    </>
                  )}
                </div>
              </div>
            ) : null}
          </div>
        )}

        {isManager && activeView === 'approvals' && (
          <div className="panel">
            <h3>Marcações aguardando revisão</h3>
            <p className="subtle">
              A revisão altera apenas o status. Data, hora, tipo e demais dados da marcação permanecem preservados.
            </p>
            <div className="review-filters">
              <div className="field review-filter-employee">
                <label htmlFor="reviewEmployeeId">Funcionário</label>
                <select
                  id="reviewEmployeeId"
                  value={reviewEmployeeId}
                  disabled={saving}
                  onChange={(event) => {
                    setReviewEmployeeId(event.target.value);
                    setSelectedReviewIds(new Set());
                  }}
                >
                  <option value="">Todos os funcionários</option>
                  {employees.map((employee) => (
                    <option key={employee.id} value={employee.id}>{employee.name}</option>
                  ))}
                </select>
              </div>
              <div className="field review-filter-month">
                <label htmlFor="reviewMonth">Mês da marcação</label>
                <input
                  id="reviewMonth"
                  type="month"
                  value={reviewMonth}
                  disabled={saving}
                  onChange={(event) => {
                    setReviewMonth(event.target.value);
                    setReviewDate('');
                    setSelectedReviewIds(new Set());
                  }}
                />
              </div>
              <div className="field review-filter-date">
                <label htmlFor="reviewDate">Data da marcação</label>
                <div className="review-filter-date-controls">
                  <input
                    id="reviewDate"
                    type="date"
                    value={reviewDate}
                    disabled={saving}
                    onChange={(event) => {
                      setReviewDate(event.target.value);
                      if (event.target.value) setReviewMonth(event.target.value.slice(0, 7));
                      setSelectedReviewIds(new Set());
                    }}
                  />
                  {reviewDate ? (
                    <button
                      type="button"
                      className="btn secondary"
                      disabled={saving}
                      onClick={() => {
                        setReviewDate('');
                        setSelectedReviewIds(new Set());
                      }}
                    >
                      Todos os dias
                    </button>
                  ) : null}
                </div>
              </div>
            </div>
            <p className="subtle">Por padrão, são exibidas as marcações do mês atual. Para consultar outro mês, selecione-o no filtro ou escolha uma data. Com o mês em branco, é usado o mês atual. O contador no menu inclui todas as pendências. Alterar qualquer filtro limpa a seleção.</p>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 16 }}>
              <button
                type="button"
                className="btn primary"
                onClick={() => void handleConfirmFilteredAttendance('selected')}
                disabled={loading || saving || bulkReviewNeedsReload || selectedPendingAttendance.length === 0}
              >
                Confirmar selecionadas ({selectedPendingAttendance.length})
              </button>
              <button
                type="button"
                className="btn secondary"
                onClick={() => void handleConfirmFilteredAttendance('all')}
                disabled={loading || saving || bulkReviewNeedsReload || filteredPendingAttendance.length === 0}
              >
                Confirmar todas as exibidas ({filteredPendingAttendance.length})
              </button>
            </div>
            {bulkReviewInFlight.current ? (
              <p role="status">Confirmando marcações... Não feche a página.</p>
            ) : null}
            {bulkReviewNeedsReload ? (
              <p role="alert">Atualize a página e confira os registros antes de confirmar novamente.</p>
            ) : null}
            <div className="table-wrap review-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Funcionário</th>
                    <th>Data</th>
                    <th>Hora</th>
                    <th>Tipo</th>
                    <th>Local</th>
                    <th>Localização GPS</th>
                    <th>Observação</th>
                    <th>Ação</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredPendingAttendance.map((entry) => (
                    <tr key={entry.id}>
                      <td>
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'inherit', font: 'inherit' }}>
                          <input
                            type="checkbox"
                            checked={selectedReviewIds.has(entry.id)}
                            disabled={saving || bulkReviewNeedsReload}
                            aria-label={`Selecionar ${entry.employeeName}, ${displayEventType(entry.type)}, ${entry.date} às ${entry.time}`}
                            onChange={(event) => {
                              const checked = event.target.checked;
                              setSelectedReviewIds((current) => {
                                const next = new Set(current);
                                if (checked) next.add(entry.id);
                                else next.delete(entry.id);
                                return next;
                              });
                            }}
                            style={{ width: 18, height: 18, padding: 0, flexShrink: 0, cursor: 'pointer' }}
                          />
                          {entry.employeeName}
                        </label>
                      </td>
                      <td>{entry.date}</td>
                      <td>{entry.time}</td>
                      <td>{displayEventType(entry.type)}</td>
                      <td>{entry.location}</td>
                      <td>
                        {mapsUrl(entry) ? (
                          <a href={mapsUrl(entry) || undefined} target="_blank" rel="noreferrer">
                            {displayCoordinates(entry)}
                          </a>
                        ) : displayCoordinates(entry)}
                      </td>
                      <td>{entry.notes || '—'}</td>
                      <td>
                        <div className="review-actions" style={{ display: 'flex', gap: 8 }}>
                          <button
                            type="button"
                            className="btn primary"
                            onClick={() => handleReviewAttendance(entry, 'confirmed')}
                            disabled={saving}
                          >
                            Confirmar
                          </button>
                          <button
                            type="button"
                            className="btn secondary"
                            onClick={() => handleReviewAttendance(entry, 'rejected')}
                            disabled={saving}
                          >
                            Rejeitar
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                  {!loading && filteredPendingAttendance.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="empty">
                        Não há marcações pendentes para os filtros selecionados.
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {isAdmin && activeView === 'administrators' && (
          <div className="panel">
            <h3>Cadastrar administrador</h3>
            <p className="subtle">
              O novo administrador terá acesso completo aos dados e às configurações da empresa vinculada à sua conta.
              Informe uma senha inicial segura e entregue-a em particular.
            </p>
            <form onSubmit={handleAdministratorSubmit}>
              <div className="form-grid">
                <div className="field">
                  <label htmlFor="administratorName">Nome completo</label>
                  <input
                    id="administratorName"
                    name="administratorName"
                    type="text"
                    autoComplete="name"
                    minLength={2}
                    maxLength={100}
                    required
                  />
                </div>
                <div className="field">
                  <label htmlFor="administratorEmail">E-mail de acesso</label>
                  <input
                    id="administratorEmail"
                    name="administratorEmail"
                    type="email"
                    autoComplete="email"
                    maxLength={254}
                    required
                  />
                </div>
                <div className="field">
                  <label htmlFor="administratorPassword">Senha inicial</label>
                  <PasswordInput
                    id="administratorPassword"
                    name="administratorPassword"
                    autoComplete="new-password"
                    minLength={8}
                    maxLength={72}
                    required
                  />
                  <span className="subtle">A senha deve ter entre 8 e 72 caracteres.</span>
                </div>
              </div>
              <div style={{ marginTop: 16 }}>
                <button type="submit" className="btn primary" disabled={saving || loading}>
                  {saving ? 'Cadastrando...' : 'Cadastrar administrador'}
                </button>
              </div>
            </form>
            <div style={{ marginTop: 28 }}>
              <h3>Administradores cadastrados</h3>
              {administratorsError ? <p role="alert" className="employee-overtime-error">{administratorsError}</p> : null}
              <div className="table-wrap">
                <table>
                  <thead><tr><th>Nome</th><th>E-mail</th><th>Situação</th><th>Ações</th></tr></thead>
                  <tbody>
                    {administrators.map((administrator) => (
                      <tr key={administrator.id}>
                        <td>{administrator.nome}</td><td>{administrator.email}</td><td>{administrator.status}</td>
                        <td>
                          <div className="employee-actions">
                            <button type="button" className="btn secondary compact" disabled={saving || administrator.status !== 'ativo'}
                              onClick={() => setAdministratorAction({ id: administrator.id, action: 'name' })}>
                              Editar nome
                            </button>
                            <button type="button" className="btn secondary compact" disabled={saving || administrator.status !== 'ativo'}
                              onClick={() => setAdministratorAction({ id: administrator.id, action: 'password' })}>
                              Alterar senha
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                    {!administratorsLoading && !administratorsError && administrators.length === 0 ? (
                      <tr><td colSpan={4} className="empty">Nenhum administrador encontrado.</td></tr>
                    ) : null}
                  </tbody>
                </table>
              </div>
              {administratorsLoading ? <p className="subtle">Carregando administradores...</p> : null}
              {administratorAction ? (
                <form ref={administratorActionFormRef} key={`${administratorAction.id}-${administratorAction.action}`} onSubmit={handleAdministratorChange} style={{ marginTop: 18 }}>
                  <h4>{administratorAction.action === 'name' ? 'Editar nome' : 'Alterar senha'}: {administrators.find((item) => item.id === administratorAction.id)?.nome}</h4>
                  <div className="form-grid">
                    <div className="field">
                      <label htmlFor="administratorChangeValue">{administratorAction.action === 'name' ? 'Nome completo' : 'Nova senha'}</label>
                      {administratorAction.action === 'name' ? (
                        <input id="administratorChangeValue" name="value" type="text"
                          defaultValue={administrators.find((item) => item.id === administratorAction.id)?.nome}
                          autoComplete="name" minLength={2} maxLength={100} required />
                      ) : (
                        <PasswordInput id="administratorChangeValue" name="value"
                          autoComplete="new-password" minLength={8} maxLength={72} required />
                      )}
                    </div>
                    <div className="field">
                      <label htmlFor="administratorCurrentPassword">Sua senha atual para confirmar</label>
                      <PasswordInput id="administratorCurrentPassword" name="currentPassword" autoComplete="current-password" maxLength={256} required />
                    </div>
                  </div>
                  <p className="subtle">Confirme com sua própria senha. Ao alterar a senha de outra pessoa, entregue a nova senha em particular.</p>
                  <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                    <button type="submit" className="btn primary" disabled={saving}>{saving ? 'Salvando...' : 'Salvar alteração'}</button>
                    <button type="button" className="btn secondary" disabled={saving} onClick={() => setAdministratorAction(null)}>Cancelar</button>
                  </div>
                </form>
              ) : null}
            </div>
          </div>
        )}

        {isManager && activeView === 'alerts' && (
          <div className="panel">
            <h3>Jornadas para Revisar</h3>
            <p className="subtle">
              São exibidas somente jornadas sem fechamento que foram seguidas por uma nova entrada do funcionário.
              Outros alertas operacionais continuam preservados no histórico, mas não aparecem nesta lista.
            </p>
            <div className="panel" style={{ marginBottom: 16 }}>
              <strong>Encerramento automático diário</strong>
              <p className="subtle">
                Quando ativado, alertas de dias anteriores são encerrados automaticamente e mantidos no histórico.
                Isso não significa que foram revisados ou corrigidos. O mesmo tipo de alerta para a mesma jornada
                ou marcação não será gerado novamente, mas outros tipos de alerta ainda poderão aparecer.
                A rotina está agendada a cada hora e depende do Supabase Cron; atualize a página para ver os resultados.
              </p>
              {autoResolveAlertsError && <p role="alert" className="employee-overtime-error">{autoResolveAlertsError}</p>}
              {autoResolveAlerts !== null && (
                <button type="button" className="btn secondary" disabled={saving}
                  onClick={() => handleAutoResolveAlerts(!autoResolveAlerts)}>
                  {autoResolveAlerts ? 'Desativar encerramento automático' : 'Ativar encerramento automático'}
                </button>
              )}
            </div>
            {alertsLoadError ? (
              <p role="alert" className="employee-overtime-error">{alertsLoadError}</p>
            ) : (
              <>
                {sessionProcessingErrors.length ? (
                  <div className="panel" role="alert" style={{ marginBottom: 16, borderColor: '#d95a5a' }}>
                    <h4>Registros que precisam de conferência técnica</h4>
                    <p className="subtle">A batida foi preservada, mas o sistema não conseguiu associá-la a uma jornada.</p>
                    {sessionProcessingErrors.map((item) => (
                      <p key={item.id}>
                        {item.employeeName} — {displayPunchType(item.eventType)} em {localDate(new Date(item.recordedAt))} {localTime(new Date(item.recordedAt))}: {item.error}
                      </p>
                    ))}
                  </div>
                ) : null}
                <div className="form-grid" style={{ marginTop: 16 }}>
                  <div className="field">
                    <label htmlFor="alertEmployeeFilter">Funcionário</label>
                    <select id="alertEmployeeFilter" value={alertEmployeeFilter} onChange={(event) => setAlertEmployeeFilter(event.target.value)}>
                      <option value="">Todos</option>
                      {employees.map((employee) => <option key={employee.id} value={employee.id}>{employee.name}</option>)}
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="alertFrom">Data inicial</label>
                    <input id="alertFrom" type="date" value={alertFrom} onChange={(event) => setAlertFrom(event.target.value)} />
                  </div>
                  <div className="field">
                    <label htmlFor="alertTo">Data final</label>
                    <input id="alertTo" type="date" value={alertTo} onChange={(event) => setAlertTo(event.target.value)} />
                  </div>
                  <div className="field">
                    <label htmlFor="alertStatusFilter">Situação</label>
                    <select id="alertStatusFilter" value={alertStatusFilter} onChange={(event) => setAlertStatusFilter(event.target.value)}>
                      <option value="">Todas</option>
                      <option value="pending">Pendente</option>
                      <option value="viewed">Visualizado</option>
                      <option value="in_review">Em análise</option>
                      <option value="resolved">Resolvido</option>
                    </select>
                  </div>
                </div>
                <p className="subtle">{filteredAttendanceAlerts.length} jornada(s) sem fechamento com nova entrada.</p>
                <div className="attendance-alert-list">
                  {filteredAttendanceAlerts.map((alert) => (
                    <article className="attendance-alert-card" key={alert.id}>
                      <h4>{alert.employeeName}</h4>
                      <dl className="attendance-alert-details">
                        <div><dt>Entrada</dt><dd>{alert.startedAt ? `${localDate(new Date(alert.startedAt))} ${localTime(new Date(alert.startedAt))}` : '—'}</dd></div>
                        <div><dt>Saída</dt><dd>{alert.endedAt ? `${localDate(new Date(alert.endedAt))} ${localTime(new Date(alert.endedAt))}` : alert.sessionStatus === 'needs_review' ? 'Pendente de revisão' : 'Em andamento'}</dd></div>
                        <div><dt>Nova entrada</dt><dd>{alert.newShiftStartedAt ? `${localDate(new Date(alert.newShiftStartedAt))} ${localTime(new Date(alert.newShiftStartedAt))}` : '—'}</dd></div>
                        <div><dt>Trabalhadas</dt><dd>{alert.workedMinutes === null ? '—' : formatOvertimeMinutes(alert.workedMinutes)}</dd></div>
                        <div><dt>Intervalos</dt><dd>{alert.breakMinutes === null ? '—' : formatOvertimeMinutes(alert.breakMinutes)}</dd></div>
                      </dl>
                      <div className="attendance-alert-description">
                        <strong>{displayAlertType(alert.alertType)}</strong>
                        <div>{alert.severity === 'critical' ? 'Crítico' : alert.severity === 'warning' ? 'Atenção' : 'Informativo'}</div>
                        <div className="subtle">{alert.description}</div>
                        {alert.attendanceRecordId ? <div className="subtle">Marcação: {alert.attendanceRecordId}</div> : null}
                      </div>
                      <div className="attendance-alert-action">
                        <strong>Situação do alerta</strong>
                        <div>{displayAlertStatus(alert.status)}</div>
                        <div className="subtle">A jornada permanece pendente de revisão até que os horários faltantes sejam corrigidos.</div>
                        {alert.resolutionNotes ? <div className="subtle">{alert.resolutionNotes}</div> : null}
                        {alert.status !== 'resolved' ? (
                          <>
                            <textarea
                              aria-label={`Justificativa para ${alert.employeeName}`}
                              placeholder="Justificativa/providência (obrigatória para resolver)"
                              value={alertNotes[alert.id] || ''}
                              onChange={(event) => setAlertNotes((current) => ({ ...current, [alert.id]: event.target.value }))}
                            />
                            <div className="attendance-alert-buttons">
                              {alert.status === 'pending' ? (
                                <button type="button" className="btn secondary" disabled={saving} onClick={() => handleReviewAlert(alert, 'viewed')}>Visualizado</button>
                              ) : null}
                              {alert.status !== 'in_review' ? (
                                <button type="button" className="btn secondary" disabled={saving} onClick={() => handleReviewAlert(alert, 'in_review')}>Em análise</button>
                              ) : null}
                              <button type="button" className="btn primary" disabled={saving} onClick={() => handleReviewAlert(alert, 'resolved')}>Resolver</button>
                            </div>
                          </>
                        ) : null}
                      </div>
                    </article>
                  ))}
                  {filteredAttendanceAlerts.length === 0 ? (
                    <p className="empty">Nenhum alerta corresponde aos filtros.</p>
                  ) : null}
                </div>
              </>
            )}
          </div>
        )}

        {isManager && activeView === 'reports' && (
          <div className="panel">
            <h3>Relatórios</h3>
            <div className="summary-grid">
              <div className="mini-box">
                <span className="subtle">Colaboradores com marcação no mês (últimos registros)</span>
                <strong>{stats.monthlyActiveEmployees}/{stats.employees}</strong>
              </div>
              <div className="mini-box">
                <span className="subtle">Atrasos hoje</span>
                <strong>{todayLoadError ? '—' : stats.late}</strong>
              </div>
              <div className="mini-box">
                <span className="subtle">Marcações carregadas neste mês</span>
                <strong>{stats.monthlyEntries}</strong>
              </div>
              <div className="mini-box">
                <span className="subtle">Escalas flexíveis</span>
                <strong>{employees.filter((employee) => employee.shift.toLowerCase() === 'flexível' || employee.shift.toLowerCase() === 'flex').length}</strong>
              </div>
            </div>
            <form onSubmit={handleReportSubmit} style={{ marginTop: 22 }}>
              <h3>Relatório detalhado de marcações</h3>
              <div className="form-grid">
                <div className="field">
                  <label htmlFor="reportFrom">Data inicial</label>
                  <input
                    id="reportFrom"
                    type="date"
                    value={reportFrom}
                    disabled={reportLoading}
                    onChange={(event) => {
                      setReportFrom(event.target.value);
                      setReportLoaded(false);
                      setReportHourlyRate('');
                    }}
                    required
                  />
                </div>
                <div className="field">
                  <label htmlFor="reportTo">Data final</label>
                  <input
                    id="reportTo"
                    type="date"
                    value={reportTo}
                    disabled={reportLoading}
                    onChange={(event) => {
                      setReportTo(event.target.value);
                      setReportLoaded(false);
                      setReportHourlyRate('');
                    }}
                    required
                  />
                </div>
                <div className="field">
                  <label htmlFor="reportEmployee">Funcionário</label>
                  <select
                    id="reportEmployee"
                    value={reportEmployeeId}
                    disabled={reportLoading}
                    onChange={(event) => {
                      setReportEmployeeId(event.target.value);
                      setReportLoaded(false);
                      setReportHourlyRate('');
                    }}
                  >
                    <option value="">Todos os funcionários</option>
                    {employees.map((employee) => (
                      <option key={employee.id} value={employee.id}>{employee.name}</option>
                    ))}
                  </select>
                </div>
              </div>
              <div style={{ marginTop: 16, display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'flex-end' }}>
                <button type="submit" className="btn primary" disabled={reportLoading || loading}>
                  {reportLoading ? 'Consultando...' : 'Consultar período'}
                </button>
                {isAdmin ? (
                  <div className="field">
                    <label htmlFor="reportExportType">Tipo de exportação</label>
                    <select id="reportExportType" value={reportExportType} disabled={reportLoading}
                      onChange={(event) => setReportExportType(event.target.value === 'dia' ? 'dia' : 'completa')}>
                      <option value="completa">Consulta completa</option>
                      <option value="dia">Por dia</option>
                    </select>
                  </div>
                ) : null}
                <button
                  type="button"
                  className="btn secondary"
                  onClick={handleReportExport}
                  disabled={!reportLoaded || reportLoading || (reportExportType === 'dia'
                    ? !reportTimesheet || (reportTimesheet.rows.length === 0 && reportTimesheet.anomalies.length === 0)
                    : reportEntries.length === 0)}
                >
                  Exportar CSV
                </button>
                {reportLoaded ? <span className="subtle">{reportEntries.length} marcação(ões) no período</span> : null}
              </div>
            </form>

            {reportLoaded ? (
              <>
              {isAdmin ? (
                <section className="employee-payment-section">
                  <h3>Relatório individual de horas e pagamento</h3>
                  {!paymentReportEmployee ? (
                    <p className="subtle">Selecione um funcionário e consulte o período para gerar o relatório individual.</p>
                  ) : (
                    <>
                      {!paymentReportEmployee.modalidadeCadastrada ? (
                        <p role="alert" className="employee-overtime-error">
                          A modalidade não está definida no cadastro. O sistema está usando a regra de mensalista;
                          confira a modalidade do funcionário antes de usar este demonstrativo.
                        </p>
                      ) : null}
                      <HourSettlements
                        key={`${paymentReportEmployee.id}:${reportFrom}:${reportTo}`}
                        companyId={companyId}
                        employeeId={paymentReportEmployee.id}
                        employeeName={paymentReportEmployee.name}
                        from={reportFrom}
                        to={reportTo}
                      />
                      <div className="employee-payment-controls">
                        <div className="field">
                          <label htmlFor="reportHourlyRate">Valor da hora (R$)</label>
                          <input
                            id="reportHourlyRate"
                            type="text"
                            inputMode="decimal"
                            autoComplete="off"
                            placeholder="Ex.: 15,00"
                            value={reportHourlyRate}
                            onChange={(event) => setReportHourlyRate(event.target.value)}
                          />
                          <span className="subtle">Informado para este relatório; não será salvo no cadastro.</span>
                        </div>
                        <button type="button" className="btn primary"
                          onClick={() => window.print()}
                          disabled={paymentReportRateCents === null || paymentReportAmountCents === null}>
                          Imprimir / salvar como PDF
                        </button>
                      </div>
                      {reportHourlyRate && paymentReportRateCents === null ? (
                        <p className="employee-overtime-error" role="alert">Informe um valor-hora válido e maior que zero, por exemplo 15,00.</p>
                      ) : null}
                      {paymentReportRateCents !== null && paymentReportAmountCents !== null && paymentReportTotals && paymentReportEmployee ? (
                        <article className="employee-payment-print">
                          <header className="employee-payment-header">
                            <strong>CONTROLE DE FREQUÊNCIA E FECHAMENTO</strong>
                            <h2>Relatório de Horas Trabalhadas e Demonstrativo de Pagamento</h2>
                            <div className="employee-payment-identification">
                              <span><strong>Funcionário:</strong> {paymentReportEmployee.name}</span>
                              <span><strong>Código:</strong> {paymentReportEmployee.registrationCode || '—'}</span>
                              <span><strong>Departamento:</strong> {paymentReportEmployee.department || '—'}</span>
                              <span><strong>Período apurado:</strong> {reportFrom.split('-').reverse().join('/')} a {reportTo.split('-').reverse().join('/')}</span>
                              <span><strong>Valor da hora:</strong> {new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(paymentReportRateCents / 100)}</span>
                              <span><strong>Emitido em:</strong> {localDate(new Date()).split('-').reverse().join('/')}</span>
                            </div>
                          </header>
                          <h3>1. Detalhamento diário de registros</h3>
                          <div className="employee-payment-table-wrap">
                            <table>
                              <thead>
                                <tr><th>Data de entrada</th><th>Dia</th><th>Períodos trabalhados</th><th>Total da jornada</th><th>Situação</th></tr>
                              </thead>
                              <tbody>
                                {paymentReportRows.map((row, index) => {
                                  const date = new Date(`${row.date}T12:00:00Z`);
                                  const weekday = new Intl.DateTimeFormat('pt-BR', {
                                    weekday: 'long',
                                    timeZone: ATTENDANCE_TIME_ZONE,
                                  }).format(date);
                                  return (
                                    <tr key={`${row.employee.id}-${row.entry.id || index}`}>
                                      <td>{row.date.split('-').reverse().join('/')}</td>
                                      <td>{weekday}</td>
                                      <td>{row.periods.length ? row.periods.map((period, periodIndex) => {
                                        const startDate = localDate(new Date(period.startAt));
                                        const endDate = localDate(new Date(period.endAt));
                                        const start = `${localTime(new Date(period.startAt))}${startDate !== row.date ? ` (${startDate.split('-').reverse().join('/')})` : ''}`;
                                        const end = `${localTime(new Date(period.endAt))}${endDate !== row.date ? ` (${endDate.split('-').reverse().join('/')})` : ''}`;
                                        return <div key={periodIndex}>{start} – {end}{row.pending ? ' *' : ''}</div>;
                                      }) : '—'}</td>
                                      <td>{row.workedMinutes === null ? 'Não incluída' : formatOvertimeMinutes(row.workedMinutes)}</td>
                                      <td>{row.workedMinutes === null ? 'Jornada incompleta' : row.pending ? 'Pendente' : 'Concluída'}</td>
                                    </tr>
                                  );
                                })}
                                {paymentReportRows.length === 0 ? (
                                  <tr><td colSpan={5} className="empty">Nenhuma jornada encontrada no período.</td></tr>
                                ) : null}
                              </tbody>
                            </table>
                          </div>
                          {paymentReportAnomalies.length ? (
                            <div className="employee-payment-note">
                              <p>Marcações inconsistentes que precisam de revisão:</p>
                              <ul>
                                {paymentReportAnomalies.map(({ punch }, index) => (
                                  <li key={punch.id || index}>
                                    {displayPunchType(punch.type)} em {localDate(new Date(punch.recordedAt)).split('-').reverse().join('/')} {localTime(new Date(punch.recordedAt))}
                                    {' '}({punch.status === 'pending' ? 'pendente' : 'confirmada'})
                                  </li>
                                ))}
                              </ul>
                            </div>
                          ) : null}
                          <p><strong>Total trabalhado em jornadas completas: </strong>
                            {formatOvertimeMinutes(paymentReportRows.reduce((total, row) => total + (row.workedMinutes ?? 0), 0))}
                          </p>
                          <p className="employee-payment-note">
                            Cada linha corresponde a uma jornada pela data da entrada. Horários de outros dias incluem a data.
                            Jornadas que terminam após o período são incluídas integralmente.
                          </p>
                          <h3>2. Demonstrativo de cálculo e valor</h3>
                          <div className="employee-payment-summary">
                            <span>{paymentReportEmployee.modalidade === 'diarista' ? 'Horas trabalhadas' : 'Horas extras'}</span>
                            <span>{formatOvertimeMinutes(paymentReportTotals.totalMinutes)}</span>
                            <span>{new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(paymentReportRateCents / 100)} / hora</span>
                            <strong>{new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(paymentReportAmountCents / 100)}</strong>
                          </div>
                          <p className="employee-payment-note">
                            {!paymentReportEmployee.modalidadeCadastrada
                              ? 'Modalidade não definida no cadastro: foi aplicada a regra de mensalista. Confira antes de usar este demonstrativo. '
                              : ''}
                            {paymentReportEmployee.modalidade === 'diarista'
                              ? 'Para diarista, o valor é calculado sobre todas as horas trabalhadas em jornadas completas.'
                              : 'Para mensalista, o valor é calculado somente sobre as horas extras apuradas no período.'}
                            {' '}Marcações pendentes estão incluídas; rejeitadas e jornadas incompletas não entram no total.
                            {' '}Horas dependentes de marcações pendentes: {formatOvertimeMinutes(paymentReportTotals.pendingMinutes)}.
                            Este demonstrativo usa as horas históricas, inclusive as já acertadas, e não representa o saldo pendente.
                            Aplica apenas o valor-hora informado; não calcula adicionais, DSR ou encargos de folha.
                          </p>
                          <h3>3. Vales e pagamentos registrados no período</h3>
                          {reportReceipts.length ? (
                            <ul>{reportReceipts.map((receipt) => (
                              <li key={receipt.id}>{receiptDate(receipt.receipt_date)} — {receipt.receipt_type === 'advance' ? 'Vale' : 'Pagamento'}: {receiptMoney(receipt.amount_cents)}</li>
                            ))}</ul>
                          ) : <p>Nenhum vale ou pagamento ativo no período.</p>}
                          {(() => {
                            const simulation = calculateAdvanceSimulation(paymentReportAmountCents,
                              reportReceipts.filter((receipt) => receipt.receipt_type === 'advance')
                                .map((receipt) => receipt.amount_cents));
                            return <>
                              <p><strong>Total de vales: {receiptMoney(simulation.total)}</strong></p>
                              {simulation.remaining !== null ? (
                                <p><strong>Simulação após abatimento dos vales: {receiptMoney(simulation.remaining)}</strong></p>
                              ) : (
                                <p>Os vales superam o valor calculado; são apresentados separadamente, sem saldo.</p>
                              )}
                            </>;
                          })()}
                          <p className="employee-payment-note">
                            Simulação apenas sobre o valor de horas acima, não sobre o salário ou a folha completa.
                            Os pagamentos são informativos e não são abatidos. Este relatório não registra fechamento
                            nem marca vales como descontados. Consulte novamente para atualizar os recibos.
                          </p>
                          <p className="employee-payment-declaration">
                            Declaro que conferi os registros de horários discriminados neste demonstrativo.
                          </p>
                          <div className="employee-payment-signatures">
                            <span>Assinatura do funcionário</span>
                            <span>Responsável / empregador</span>
                          </div>
                        </article>
                      ) : null}
                    </>
                  )}
                </section>
              ) : null}
              {isAdmin && reportTimesheet ? (
                <div className="timesheet-print" style={{ marginTop: 22 }}>
                  <div className="timesheet-print-button">
                    <button type="button" className="btn secondary" onClick={() => handlePrintTimesheet()}>
                      Imprimir quadro / salvar como PDF
                    </button>{' '}
                    {!reportEmployeeId ? (
                      <button type="button" className="btn secondary" disabled={!employeeTimesheets.length}
                        onClick={() => handlePrintTimesheet(true)}>
                        Imprimir um quadro por funcionário / salvar em PDF
                      </button>
                    ) : null}
                    {!reportEmployeeId ? <p className="subtle">O PDF separado inclui todos os funcionários cadastrados, mesmo sem jornadas no período.</p> : null}
                  </div>
                  <div className="timesheet-combined">
                    <TimesheetContent timesheet={reportTimesheet} from={reportFrom} to={reportTo} />
                  </div>
                  <div className="timesheet-by-employee">
                    {employeeTimesheets.map(({ employee, timesheet }) => (
                      <section className="timesheet-employee" key={employee.id}>
                        <TimesheetContent timesheet={timesheet} from={reportFrom} to={reportTo} employeeName={employee.name} />
                      </section>
                    ))}
                  </div>
                </div>
              ) : null}
              <div style={{ marginTop: 22 }}>
                <h3>Horas extras no período</h3>
                <p className="subtle">
                  Total: <strong>{formatOvertimeMinutes(reportOvertime.reduce((total, item) => total + item.totalMinutes, 0))}</strong>.
                  {' '}O período seleciona jornadas pela data da entrada; as horas são distribuídas pelas datas locais efetivamente trabalhadas, inclusive após a data final.
                  Marcações pendentes são incluídas; rejeitadas e jornadas incompletas ou com mais de 48 horas não são somadas.
                  Revise eventuais marcações inconsistentes.
                </p>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr><th>Funcionário</th><th>Total de horas extras</th><th>Inclui pendentes</th><th>Data trabalhada</th></tr>
                    </thead>
                    <tbody>
                      {reportOvertime.map((item) => (
                        <tr key={item.employee.id}>
                          <td>{item.employee.name}</td>
                          <td>{formatOvertimeMinutes(item.totalMinutes)}</td>
                          <td>{formatOvertimeMinutes(item.pendingMinutes)}</td>
                          <td>{item.days.length
                            ? item.days.map((day) => `${day.date.split('-').reverse().join('/')}: ${formatOvertimeMinutes(day.minutes)}`).join(' · ')
                            : '—'}</td>
                        </tr>
                      ))}
                      {reportOvertime.length === 0 ? (
                        <tr><td colSpan={4} className="empty">Nenhum funcionário encontrado.</td></tr>
                      ) : null}
                    </tbody>
                  </table>
                </div>
              </div>
              <div className="table-wrap" style={{ marginTop: 18 }}>
                <table>
                  <thead>
                    <tr>
                      <th>Funcionário</th>
                      <th>Data</th>
                      <th>Hora</th>
                      <th>Tipo</th>
                      <th>Status</th>
                      <th>Local</th>
                      <th>Localização GPS</th>
                    </tr>
                  </thead>
                  <tbody>
                    {reportEntries.map((entry) => (
                      <tr key={entry.id}>
                        <td>{entry.employeeName}</td>
                        <td>{entry.date}</td>
                        <td>{entry.time}</td>
                        <td>{displayEventType(entry.type)}</td>
                        <td>{entry.status === 'pending' ? 'Pendente' : entry.status === 'confirmed' ? 'Confirmado' : 'Rejeitado'}</td>
                        <td>{entry.location}</td>
                        <td>
                          {mapsUrl(entry) ? (
                            <a href={mapsUrl(entry) || undefined} target="_blank" rel="noreferrer">
                              {displayCoordinates(entry)}
                            </a>
                          ) : displayCoordinates(entry)}
                        </td>
                      </tr>
                    ))}
                    {reportEntries.length === 0 ? (
                      <tr><td colSpan={7} className="empty">Nenhuma marcação encontrada no período.</td></tr>
                    ) : null}
                  </tbody>
                </table>
              </div>
              </>
            ) : null}
          </div>
        )}
      </main>
    </div>
  );
}
