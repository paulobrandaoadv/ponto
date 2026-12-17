-- Apply after secure_rls.sql, first in a test database.
begin;

create table public.hour_settlements (
  id uuid primary key,
  company_id uuid not null references public.companies(id),
  employee_id uuid not null,
  period_start date not null,
  period_end date not null,
  total_minutes integer not null check (total_minutes > 0),
  snapshot jsonb not null,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  cancelled_at timestamptz,
  cancelled_by uuid,
  cancellation_reason text,
  check (period_start <= period_end),
  check ((cancelled_at is null and cancelled_by is null and cancellation_reason is null) or
    (cancelled_at is not null and cancelled_by is not null and cancellation_reason is not null
      and length(trim(cancellation_reason)) > 0))
);

create index hour_settlements_employee_period_idx
  on public.hour_settlements (company_id, employee_id, period_start, period_end);
alter table public.hour_settlements enable row level security;
revoke all on public.hour_settlements from public, anon, authenticated;
grant select on public.hour_settlements to authenticated;
create policy hour_settlements_admin_read on public.hour_settlements for select to authenticated
  using (company_id = (select public.app_current_company_id()) and
    (select public.app_current_role()) = 'admin');

create function public.hour_settlement_fingerprint(p_employee_id uuid)
returns text language plpgsql security definer set search_path = public, pg_temp as $$
declare
  employee_row public.employees%rowtype;
  punches jsonb;
  settlements jsonb;
begin
  if auth.uid() is null or (select public.app_current_role()) is distinct from 'admin' then
    raise exception 'Somente administradores ativos podem consultar acertos.';
  end if;
  select * into employee_row from public.employees
    where id = p_employee_id and company_id = (select public.app_current_company_id());
  if not found then raise exception 'Funcionário não encontrado na sua empresa.'; end if;
  select coalesce(jsonb_agg(jsonb_build_array(id, event_type, recorded_at, status,
    work_session_id, starts_new_shift) order by recorded_at, id), '[]'::jsonb)
    into punches from public.attendance_records
    where employee_id = p_employee_id and company_id = employee_row.company_id;
  select coalesce(jsonb_agg(jsonb_build_array(id, period_start, period_end, total_minutes,
    snapshot, cancelled_at, cancellation_reason) order by created_at, id), '[]'::jsonb)
    into settlements from public.hour_settlements
    where employee_id = p_employee_id and company_id = employee_row.company_id;
  return md5(jsonb_build_array(employee_row.modalidade, employee_row.jornada,
    employee_row.sabado_ate_meio_dia, punches, settlements)::text);
end;
$$;

create function public.create_hour_settlement(
  p_id uuid, p_employee_id uuid, p_start date, p_end date, p_snapshot jsonb, p_fingerprint text
) returns public.hour_settlements
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  company uuid;
  result public.hour_settlements;
  calculated bigint;
begin
  if auth.uid() is null or (select public.app_current_role()) is distinct from 'admin' then
    raise exception 'Somente administradores ativos podem registrar acertos.';
  end if;
  company := (select public.app_current_company_id());
  if company is null or p_id is null or p_employee_id is null or p_start is null or
    p_end is null or p_start > p_end or p_fingerprint is null or p_snapshot is null or
    jsonb_typeof(p_snapshot->'shifts') is distinct from 'array' or
    jsonb_typeof(p_snapshot->'punches') is distinct from 'array' then
    raise exception 'Dados de acerto inválidos.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_employee_id::text, 0));
  select * into result from public.hour_settlements where id = p_id;
  if found then
    if result.company_id = company and result.created_by = auth.uid() and
      result.employee_id = p_employee_id and result.period_start = p_start and
      result.period_end = p_end and result.snapshot = p_snapshot then
      return result;
    end if;
    raise exception 'Identificador de acerto já utilizado.';
  end if;
  if public.hour_settlement_fingerprint(p_employee_id) is distinct from p_fingerprint then
    raise exception 'As marcações, o cadastro ou os acertos mudaram. Consulte novamente antes de acertar.';
  end if;
  if (select count(*) <> count(distinct item->>'id')
      from jsonb_array_elements(p_snapshot->'punches') item)
    or exists (
      select 1 from jsonb_array_elements(p_snapshot->'punches') item
      where nullif(item->>'id', '') is null or not exists (
        select 1 from public.attendance_records record
        where record.id::text = item->>'id' and record.company_id = company
          and record.employee_id = p_employee_id
          and record.event_type = item->>'type'
          and record.recorded_at = (item->>'recordedAt')::timestamptz
          and record.status = item->>'status'
          and record.starts_new_shift = (item->>'startsNewShift')::boolean
          and coalesce(record.work_session_id::text, '') = coalesce(item->>'workSessionId', '')
      )
    ) or exists (
      select 1 from public.attendance_records record
      where record.company_id = company and record.employee_id = p_employee_id
        and (record.recorded_at at time zone 'America/Campo_Grande')::date between p_start and p_end
        and not exists (select 1 from jsonb_array_elements(p_snapshot->'punches') item
          where item->>'id' = record.id::text)
    ) then
    raise exception 'As marcações não correspondem à consulta. Consulte novamente antes de acertar.';
  end if;
  if exists (select 1 from public.hour_settlements where company_id = company
    and employee_id = p_employee_id and cancelled_at is null
    and period_start <= p_end and period_end >= p_start) then
    raise exception 'O período já possui um acerto ativo. Consulte ou cancele o acerto existente.';
  end if;
  if (select count(*) <> count(distinct item->>'entryId')
    from jsonb_array_elements(p_snapshot->'shifts') item)
    or exists (select 1 from jsonb_array_elements(p_snapshot->'shifts') item
    where (item->>'date')::date not between p_start and p_end or
      (item->>'minutes')::integer < 0 or nullif(item->>'entryId', '') is null or not exists (
        select 1 from public.attendance_records record
        where record.id::text = item->>'entryId' and record.company_id = company
          and record.employee_id = p_employee_id and record.event_type = 'entrada'
          and record.status in ('confirmed', 'pending')
          and (record.recorded_at at time zone 'America/Campo_Grande')::date = (item->>'date')::date
      )) then
    raise exception 'Jornadas do acerto inválidas.';
  end if;
  select coalesce(sum((item->>'minutes')::bigint), 0) into calculated
    from jsonb_array_elements(p_snapshot->'shifts') item;
  if calculated <= 0 or calculated > 2147483647 then
    raise exception 'Não há horas válidas para acertar no período.';
  end if;
  insert into public.hour_settlements
    (id, company_id, employee_id, period_start, period_end, total_minutes, snapshot, created_by)
  values (p_id, company, p_employee_id, p_start, p_end, calculated::integer, p_snapshot, auth.uid())
  returning * into result;
  insert into public.audit_logs (table_name, record_id, user_id, action, new_values)
    values ('hour_settlements', result.id, auth.uid(), 'hours_settled', to_jsonb(result));
  return result;
end;
$$;

create function public.cancel_hour_settlement(p_id uuid, p_reason text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare
  previous public.hour_settlements;
  updated public.hour_settlements;
begin
  if auth.uid() is null or (select public.app_current_role()) is distinct from 'admin' then
    raise exception 'Somente administradores ativos podem cancelar acertos.';
  end if;
  if p_reason is null or length(trim(p_reason)) not between 1 and 1000 then
    raise exception 'Informe o motivo do cancelamento.';
  end if;
  select * into previous from public.hour_settlements
    where id = p_id and company_id = (select public.app_current_company_id()) for update;
  if not found then raise exception 'Acerto não encontrado.'; end if;
  if previous.cancelled_at is not null then raise exception 'Este acerto já foi cancelado.'; end if;
  update public.hour_settlements set cancelled_at = now(), cancelled_by = auth.uid(),
    cancellation_reason = trim(p_reason) where id = p_id returning * into updated;
  insert into public.audit_logs (table_name, record_id, user_id, action, old_values, new_values)
    values ('hour_settlements', updated.id, auth.uid(), 'hours_settlement_cancelled',
      to_jsonb(previous), to_jsonb(updated));
end;
$$;

revoke all on function public.hour_settlement_fingerprint(uuid) from public, anon;
revoke all on function public.create_hour_settlement(uuid, uuid, date, date, jsonb, text) from public, anon;
revoke all on function public.cancel_hour_settlement(uuid, text) from public, anon;
grant execute on function public.hour_settlement_fingerprint(uuid) to authenticated;
grant execute on function public.create_hour_settlement(uuid, uuid, date, date, jsonb, text) to authenticated;
grant execute on function public.cancel_hour_settlement(uuid, text) to authenticated;
commit;
