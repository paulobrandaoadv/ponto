'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { DEFAULT_WORK_SCHEDULE, formatOvertimeMinutes, serializeWorkSchedule } from '@/lib/attendance-overtime';
import { buildSettlementSnapshot, settlementBalance, type HourSettlement, type SettlementEmployee, type SettlementPunch } from '@/lib/hour-settlements';
import { supabase } from '@/lib/supabase';

type Props = { companyId: string; employeeId: string; employeeName: string; from: string; to: string };
type Loaded = {
  employee: SettlementEmployee;
  punches: SettlementPunch[];
  settlements: HourSettlement[];
  fingerprint: string;
};

export default function HourSettlements({ companyId, employeeId, employeeName, from, to }: Props) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [reason, setReason] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const requestId = useRef<string | null>(null);
  const inFlight = useRef(false);

  const load = useCallback(async () => {
    if (!supabase) throw new Error('Não foi possível conectar ao sistema.');
    const client = supabase;
    const fingerprint = async () => {
      const { data, error: failure } = await client.rpc('hour_settlement_fingerprint', { p_employee_id: employeeId });
      if (failure || typeof data !== 'string') throw new Error(failure?.message || 'Não foi possível verificar as marcações.');
      return data;
    };
    const before = await fingerprint();
    const { data: row, error: employeeError } = await supabase.from('employees')
      .select('id, modalidade, jornada, sabado_ate_meio_dia')
      .eq('company_id', companyId).eq('id', employeeId).single();
    if (employeeError || !row) throw new Error(employeeError?.message || 'Funcionário não encontrado.');
    if (row.modalidade !== 'diarista' && row.modalidade !== 'mensalista') {
      throw new Error('Defina a modalidade do funcionário no cadastro antes de registrar acertos.');
    }
    const employee: SettlementEmployee = {
      id: row.id,
      modalidade: row.modalidade,
      shift: row.jornada?.toLowerCase() === 'flex' || row.jornada?.toLowerCase() === 'flexível'
        ? 'Flexível' : row.jornada || serializeWorkSchedule(DEFAULT_WORK_SCHEDULE),
      saturdayUntilNoon: Boolean(row.sabado_ate_meio_dia),
    };
    const punches: SettlementPunch[] = [];
    const settlements: HourSettlement[] = [];
    const size = 500;
    for (let offset = 0; ; offset += size) {
      const { data, error: failure } = await supabase.from('attendance_records')
        .select('id,event_type,recorded_at,status,work_session_id,starts_new_shift')
        .eq('company_id', companyId).eq('employee_id', employeeId)
        .order('recorded_at').order('id').range(offset, offset + size - 1);
      if (failure) throw new Error(`Não foi possível consultar as marcações: ${failure.message}`);
      punches.push(...data.map((item) => ({
        id: item.id, type: item.event_type, recordedAt: item.recorded_at, status: item.status,
        workSessionId: item.work_session_id, startsNewShift: item.starts_new_shift,
      })));
      if (data.length < size) break;
    }
    for (let offset = 0; ; offset += size) {
      const { data, error: failure } = await supabase.from('hour_settlements').select('*')
        .eq('company_id', companyId).eq('employee_id', employeeId)
        .order('created_at', { ascending: false }).order('id').range(offset, offset + size - 1);
      if (failure) throw new Error(`Não foi possível consultar os acertos: ${failure.message}`);
      settlements.push(...data as HourSettlement[]);
      if (data.length < size) break;
    }
    const after = await fingerprint();
    if (before !== after) throw new Error('As marcações, o cadastro ou os acertos mudaram durante a consulta. Consulte novamente.');
    settlementBalance(employee, punches, settlements, from, to);
    if (requestId.current && settlements.some((item) => item.id === requestId.current)) requestId.current = null;
    return { employee, punches, settlements, fingerprint: after };
  }, [companyId, employeeId, from, to]);

  useEffect(() => {
    let active = true;
    setLoaded(null);
    setError('');
    load().then((data) => { if (active) setLoaded(data); })
      .catch((failure: unknown) => { if (active) setError(failure instanceof Error ? failure.message : 'Erro ao consultar acertos.'); });
    return () => { active = false; };
  }, [load]);

  const refresh = async () => {
    setLoaded(null);
    const data = await load();
    setLoaded(data);
  };

  const settle = async () => {
    if (!supabase || !loaded || inFlight.current) return;
    const snapshot = buildSettlementSnapshot(loaded.employee, loaded.punches, from, to);
    const minutes = snapshot.shifts.reduce((sum, shift) => sum + shift.minutes, 0);
    if (!window.confirm(`Registrar como acertadas ${formatOvertimeMinutes(minutes)} de ${employeeName} no período de ${from} a ${to}? As marcações serão preservadas.`)) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    requestId.current ||= crypto.randomUUID();
    let saved = false;
    try {
      const { error: failure } = await supabase.rpc('create_hour_settlement', {
        p_id: requestId.current, p_employee_id: employeeId, p_start: from, p_end: to,
        p_snapshot: snapshot, p_fingerprint: loaded.fingerprint,
      });
      if (failure) throw new Error(failure.message);
      saved = true;
      requestId.current = null;
      setMessage('Acerto registrado. As marcações e o histórico foram preservados.');
      await refresh();
    } catch (failure) {
      const detail = failure instanceof Error ? failure.message : 'erro de conexão';
      setError(saved
        ? `O acerto foi registrado, mas a consulta não foi atualizada: ${detail}. Consulte novamente.`
        : `Não foi possível confirmar o acerto: ${detail}. Consulte o histórico antes de tentar novamente.`);
      setLoaded(null);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const cancel = async (item: HourSettlement) => {
    if (!supabase || inFlight.current) return;
    const cancellationReason = reason[item.id]?.trim();
    if (!cancellationReason) { setError('Informe o motivo do cancelamento.'); return; }
    if (!window.confirm('Cancelar este acerto e devolver as horas ao saldo pendente? O histórico será mantido.')) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    let cancelled = false;
    try {
      const { error: failure } = await supabase.rpc('cancel_hour_settlement', { p_id: item.id, p_reason: cancellationReason });
      if (failure) throw new Error(failure.message);
      cancelled = true;
      setMessage('Acerto cancelado. O histórico foi preservado.');
      await refresh();
    } catch (failure) {
      const detail = failure instanceof Error ? failure.message : 'erro de conexão';
      setError(cancelled
        ? `O acerto foi cancelado, mas a consulta não foi atualizada: ${detail}. Consulte novamente.`
        : `Não foi possível confirmar o cancelamento: ${detail}. Consulte o histórico antes de tentar novamente.`);
      setLoaded(null);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const balance = loaded ? settlementBalance(loaded.employee, loaded.punches, loaded.settlements, from, to) : null;
  const overlapping = loaded?.settlements.some((item) => !item.cancelled_at && item.period_start <= to && item.period_end >= from);
  return <section>
    <h3>Acerto de horas</h3>
    <p className="subtle">Diaristas: horas trabalhadas. Mensalistas: horas extras. Jornadas são selecionadas pela data de entrada, inclusive quando terminam no dia seguinte. Marcações pendentes são incluídas; jornadas incompletas não são somadas.</p>
    {error ? <p role="alert" className="employee-overtime-error">{error}</p> : null}
    {message ? <p role="status">{message}</p> : null}
    {!loaded && !error ? <p>Consultando acertos...</p> : null}
    {!loaded && error ? <button className="btn secondary" type="button" disabled={busy} onClick={() => {
      setError('');
      void refresh().catch((failure: unknown) => setError(failure instanceof Error ? failure.message : 'Erro ao consultar acertos.'));
    }}>Consultar acertos novamente</button> : null}
    {loaded && balance ? <>
      <p>Total histórico no período: <strong>{formatOvertimeMinutes(balance.total)}</strong></p>
      {balance.pending === null ? <p role="alert" className="employee-overtime-error">
        Há acertos que precisam de revisão porque marcações ou dados do funcionário mudaram. O saldo não pode ser calculado com segurança; confira e cancele o acerto com motivo, se necessário.
      </p> : <>
        <p>Horas acertadas: <strong>{formatOvertimeMinutes(balance.settled || 0)}</strong></p>
        <p>Saldo pendente: <strong>{formatOvertimeMinutes(balance.pending)}</strong></p>
      </>}
      {overlapping ? <p className="subtle">O período consultado sobrepõe um acerto ativo. Para outro acerto, selecione um período sem sobreposição.</p> : null}
      <button className="btn secondary" type="button" disabled={busy || Boolean(overlapping) || balance.pending === null || balance.pending === 0}
        onClick={() => void settle()}>Marcar período como acertado</button>
      <h4>Histórico de acertos</h4>
      {loaded.settlements.length ? <ul>{loaded.settlements.map((item) => <li key={item.id}>
        {item.period_start.split('-').reverse().join('/')} a {item.period_end.split('-').reverse().join('/')} — {formatOvertimeMinutes(item.total_minutes)}
        {item.cancelled_at ? ` — Cancelado: ${item.cancellation_reason}` : ' — Ativo'}
        {!item.cancelled_at ? <div className="field">
          <label htmlFor={`settlement-reason-${item.id}`}>Motivo para cancelar este acerto</label>
          <input id={`settlement-reason-${item.id}`} maxLength={1000} value={reason[item.id] || ''}
            onChange={(event) => setReason({ ...reason, [item.id]: event.target.value })} />
          <button type="button" className="btn secondary" disabled={busy} onClick={() => void cancel(item)}>Cancelar acerto</button>
        </div> : null}
      </li>)}</ul> : <p>Nenhum acerto registrado.</p>}
    </> : null}
  </section>;
}
