-- Apply only after testing, after continuous_work_sessions.sql,
-- block_duplicate_employee_entry.sql, reconcile_late_attendance.sql and
-- daily_alert_resolution.sql.
-- Existing timestamps and statuses of attendance records are not rewritten.
begin;

alter table public.work_sessions
  drop constraint if exists work_sessions_status_check,
  drop constraint if exists work_sessions_check;
alter table public.work_sessions
  add constraint work_sessions_status_check
    check (status in ('open', 'closed', 'needs_review')),
  add constraint work_sessions_check
    check ((status in ('open', 'needs_review') and ended_at is null)
      or (status = 'closed' and ended_at is not null));

alter table public.attendance_records
  add column if not exists starts_new_shift boolean not null default false,
  add column if not exists previous_work_session_id uuid references public.work_sessions(id);

create or replace function public.block_duplicate_employee_entry()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  last_event text;
  last_recorded_at timestamptz;
begin
  if auth.uid() is null or (select public.app_current_role()) is distinct from 'funcionario' then
    return new;
  end if;

  perform pg_advisory_xact_lock(hashtextextended(new.employee_id::text, 0));

  select recorded_at into last_recorded_at
  from public.attendance_records
  where employee_id = new.employee_id and status <> 'rejected'
  order by recorded_at desc, id desc
  limit 1;
  if last_recorded_at is not null and new.recorded_at <= last_recorded_at then
    raise exception 'O horário da marcação não é posterior à última marcação. Atualize a página e tente novamente.';
  end if;
  select event_type into last_event
  from public.attendance_records record
  where record.employee_id = new.employee_id and record.status <> 'rejected'
    and not exists (
      select 1 from public.attendance_records boundary_record
      where boundary_record.employee_id = record.employee_id
        and boundary_record.starts_new_shift
        and (boundary_record.recorded_at, boundary_record.id) > (record.recorded_at, record.id)
    )
  order by record.recorded_at desc, record.id desc
  limit 1;

  if new.event_type = 'entrada'
    and current_setting('ponto.restart_employee', true) = new.employee_id::text then
    return new;
  end if;

  if new.event_type = 'entrada' and (exists (
    select 1 from public.work_sessions
    where employee_id = new.employee_id and status = 'open'
  ) or exists (
    select 1 from public.attendance_records entry
    where entry.employee_id = new.employee_id
      and entry.event_type = 'entrada'
      and entry.status <> 'rejected'
      and not exists (
        select 1 from public.attendance_records boundary_record
        where boundary_record.employee_id = entry.employee_id
          and boundary_record.starts_new_shift
          and (boundary_record.recorded_at, boundary_record.id) > (entry.recorded_at, entry.id)
      )
      and not exists (
        select 1 from public.attendance_records exit_record
        where exit_record.employee_id = entry.employee_id
          and exit_record.event_type = 'saida'
          and exit_record.status <> 'rejected'
          and (exit_record.recorded_at, exit_record.id) > (entry.recorded_at, entry.id)
      )
  )) then
    raise exception 'Já existe uma jornada aberta. Não é possível registrar outra entrada. Se necessário, solicite a revisão ao administrador.';
  end if;

  if last_event = new.event_type then
    raise exception 'A última marcação já é deste tipo. Não é possível registrá-la novamente em sequência. Se necessário, solicite a revisão ao administrador.';
  end if;
  if last_event = 'saida' and new.event_type <> 'entrada' then
    raise exception 'A jornada anterior foi encerrada. A próxima marcação deve ser uma entrada.';
  end if;
  return new;
end;
$$;

create or replace function public.record_new_shift_after_incomplete(
  p_previous_session_id uuid,
  p_request_id uuid,
  p_location text,
  p_notes text,
  p_latitude double precision,
  p_longitude double precision,
  p_accuracy double precision,
  p_challenge_id uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  employee_row public.employees%rowtype;
  session_row public.work_sessions%rowtype;
  record_row public.attendance_records%rowtype;
  record_id uuid;
begin
  if auth.uid() is null or (select public.app_current_role()) is distinct from 'funcionario' then
    raise exception 'Somente funcionário autenticado pode registrar o próprio ponto.';
  end if;
  if p_previous_session_id is null or p_request_id is null then
    raise exception 'Não foi possível identificar a jornada anterior ou a solicitação.';
  end if;
  select * into employee_row from public.employees
  where user_id = auth.uid() and company_id = (select public.app_current_company_id())
    and lower(status) = 'ativo'
  limit 1;
  if not found then
    raise exception 'Não há cadastro ativo de funcionário vinculado a esta conta.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(employee_row.id::text, 0));

  select * into record_row from public.attendance_records
  where employee_id = employee_row.id and client_request_id = p_request_id;
  if found then
    if record_row.starts_new_shift and record_row.previous_work_session_id = p_previous_session_id then
      return record_row.id;
    end if;
    raise exception 'Esta solicitação já foi usada para outra marcação.';
  end if;

  select * into session_row from public.work_sessions
  where id = p_previous_session_id and employee_id = employee_row.id
    and company_id = employee_row.company_id and status = 'open'
  for update;
  if not found then
    raise exception 'A jornada anterior foi alterada. Atualize a página e confira a última marcação.';
  end if;
  if exists (
    select 1 from public.attendance_records
    where work_session_id = session_row.id and status <> 'rejected'
      and recorded_at >= now()
  ) then
    raise exception 'A jornada anterior possui horário igual ou posterior ao atual. Solicite revisão ao administrador.';
  end if;

  update public.work_sessions set status = 'needs_review', updated_at = now()
  where id = session_row.id;
  perform set_config('ponto.restart_employee', employee_row.id::text, true);

  if p_challenge_id is null then
    record_id := public.record_own_attendance(
      p_location, p_notes, p_latitude, p_longitude, p_accuracy, p_request_id, 'entrada'
    );
  else
    record_id := public.record_own_attendance_with_face(
      p_location, p_notes, p_latitude, p_longitude, p_accuracy,
      p_challenge_id, p_request_id, 'entrada'
    );
  end if;
  perform set_config('ponto.restart_employee', '', true);

  update public.attendance_records
  set starts_new_shift = true, previous_work_session_id = session_row.id
  where id = record_id and employee_id = employee_row.id
    and event_type = 'entrada' and work_session_id is not null and work_session_error is null
  returning * into record_row;
  if not found then
    raise exception 'Não foi possível iniciar a nova jornada com segurança.';
  end if;
  if not exists (
    select 1 from public.work_sessions
    where id = record_row.work_session_id and employee_id = employee_row.id and status = 'open'
  ) then
    raise exception 'Não foi possível verificar a nova jornada.';
  end if;

  insert into public.attendance_alerts (
    company_id, employee_id, work_session_id, attendance_record_id,
    alert_type, severity, description
  ) values (
    employee_row.company_id, employee_row.id, session_row.id, record_id,
    'unfinished_shift', 'critical',
    'Nova entrada registrada com a jornada anterior incompleta. Confira e registre os horários faltantes.'
  );
  insert into public.audit_logs (table_name, record_id, user_id, action, old_values, new_values)
  values (
    'work_sessions', session_row.id, auth.uid(), 'attendance_shift_needs_review',
    jsonb_build_object('status', 'open'),
    jsonb_build_object('status', 'needs_review', 'new_entry_id', record_id)
  );
  return record_id;
end;
$$;

revoke all on function public.record_new_shift_after_incomplete(
  uuid, uuid, text, text, double precision, double precision, double precision, uuid
) from public, anon;
grant execute on function public.record_new_shift_after_incomplete(
  uuid, uuid, text, text, double precision, double precision, double precision, uuid
) to authenticated;

create or replace function public.route_late_attendance_to_review_shift()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  target_session_id uuid;
begin
  if auth.uid() is null or not (select public.app_is_company_manager())
    or new.work_session_id is not null or new.status = 'rejected' then
    return new;
  end if;

  perform pg_advisory_xact_lock(hashtextextended(new.employee_id::text, 0));
  select s.id into target_session_id
  from public.work_sessions s
  where s.employee_id = new.employee_id and s.company_id = new.company_id
    and s.started_at <= new.recorded_at
    and new.recorded_at < (
      select min(next_entry.recorded_at)
      from public.attendance_records next_entry
      where next_entry.previous_work_session_id = s.id and next_entry.starts_new_shift
    )
  order by s.started_at desc
  limit 1;
  if found then
    new.work_session_id := target_session_id;
  end if;
  return new;
end;
$$;

revoke all on function public.route_late_attendance_to_review_shift() from public, anon, authenticated;
drop trigger if exists attendance_route_late_review_shift on public.attendance_records;
create trigger attendance_route_late_review_shift
  before insert on public.attendance_records
  for each row execute function public.route_late_attendance_to_review_shift();

create or replace function public.reconcile_review_shift()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  session_row public.work_sessions%rowtype;
  boundary timestamptz;
  punch record;
  previous_type text;
  previous_time timestamptz;
  final_id uuid;
  valid_sequence boolean := true;
  unlinked_ids uuid[] := '{}';
begin
  if auth.uid() is null or not (select public.app_is_company_manager())
    or new.work_session_id is null then
    return new;
  end if;
  select * into session_row from public.work_sessions
  where id = new.work_session_id
    and exists (
      select 1 from public.attendance_records boundary_record
      where boundary_record.previous_work_session_id = work_sessions.id
        and boundary_record.starts_new_shift
    )
  for update;
  if not found then return new; end if;

  select min(recorded_at) into boundary from public.attendance_records
  where previous_work_session_id = session_row.id and starts_new_shift;
  if boundary is null then
    raise exception 'Não foi possível identificar o limite da jornada em revisão.';
  end if;

  for punch in
    select id, event_type, recorded_at, work_session_id, company_id
    from public.attendance_records
    where employee_id = session_row.employee_id and status <> 'rejected'
      and recorded_at >= session_row.started_at and recorded_at < boundary
    order by recorded_at, id
  loop
    if punch.company_id <> session_row.company_id
      or (punch.work_session_id is not null and punch.work_session_id <> session_row.id)
      or (previous_time is not null and punch.recorded_at <= previous_time) then
      valid_sequence := false;
    end if;
    if previous_type is null then
      if punch.event_type <> 'entrada' or punch.recorded_at <> session_row.started_at
        or punch.work_session_id is distinct from session_row.id then
        valid_sequence := false;
      end if;
    elsif not (
      (previous_type in ('entrada', 'retorno_almoco') and punch.event_type in ('saida_almoco', 'saida'))
      or (previous_type = 'saida_almoco' and punch.event_type = 'retorno_almoco')
    ) then
      valid_sequence := false;
    end if;
    if punch.work_session_id is null then
      unlinked_ids := array_append(unlinked_ids, punch.id);
    end if;
    previous_type := punch.event_type;
    previous_time := punch.recorded_at;
    final_id := punch.id;
  end loop;

  if valid_sequence and previous_type = 'saida' and not exists (
    select 1 from public.attendance_records r
    where r.work_session_id = session_row.id and r.status <> 'rejected'
      and (r.recorded_at < session_row.started_at or r.recorded_at > previous_time)
  ) then
    update public.attendance_records set work_session_id = session_row.id
    where id = any(unlinked_ids) and work_session_id is null;
    insert into public.audit_logs (table_name, record_id, user_id, action, old_values, new_values)
    select 'attendance_records', id, auth.uid(), 'attendance_session_reconciled',
      jsonb_build_object('work_session_id', null),
      jsonb_build_object('work_session_id', session_row.id, 'reason', 'Reconciliação de jornada incompleta.')
    from unnest(unlinked_ids) as id;
    if session_row.status <> 'closed' or session_row.ended_at is distinct from previous_time then
      update public.work_sessions
      set status = 'closed', ended_at = previous_time, updated_at = now()
      where id = session_row.id;
      insert into public.audit_logs (table_name, record_id, user_id, action, old_values, new_values)
      values ('work_sessions', session_row.id, auth.uid(), 'attendance_session_reconciled',
        jsonb_build_object('status', session_row.status, 'ended_at', session_row.ended_at),
        jsonb_build_object('status', 'closed', 'ended_at', previous_time, 'exit_record_id', final_id));
    end if;
    perform public.evaluate_work_session_alerts(session_row.id);
  elsif session_row.status <> 'needs_review' then
    update public.work_sessions set status = 'needs_review', ended_at = null, updated_at = now()
    where id = session_row.id;
    insert into public.audit_logs (table_name, record_id, user_id, action, old_values, new_values)
    values ('work_sessions', session_row.id, auth.uid(), 'attendance_shift_needs_review',
      jsonb_build_object('status', session_row.status, 'ended_at', session_row.ended_at),
      jsonb_build_object('status', 'needs_review', 'ended_at', null));
  end if;
  return new;
end;
$$;

revoke all on function public.reconcile_review_shift() from public, anon, authenticated;
drop trigger if exists attendance_zy_reconcile_review_shift on public.attendance_records;
create trigger attendance_zy_reconcile_review_shift
  after insert or update of status on public.attendance_records
  for each row execute function public.reconcile_review_shift();

create or replace function public.auto_resolve_past_attendance_alerts()
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  with candidates as (
    select alert.id, alert.status, alert.resolution_notes
    from public.attendance_alerts alert
    join public.attendance_alert_settings settings on settings.company_id = alert.company_id
    where settings.auto_resolve_daily
      and alert.alert_type <> 'unfinished_shift'
      and alert.status in ('pending', 'viewed', 'in_review')
      and alert.created_at < (date_trunc('day', now() at time zone 'America/Campo_Grande')
        at time zone 'America/Campo_Grande')
    for update of alert
  ), resolved as (
    update public.attendance_alerts alert
    set status = 'resolved',
        resolution_notes = concat_ws(E'\n', nullif(candidates.resolution_notes, ''),
          'Encerrado automaticamente ao virar o dia; não indica revisão nem correção da situação.'),
        resolved_by = null,
        resolved_at = now(),
        updated_at = now()
    from candidates
    where alert.id = candidates.id
    returning alert.id, candidates.status as previous_status,
      candidates.resolution_notes as previous_notes, alert.resolution_notes
  )
  insert into public.audit_logs (table_name, record_id, user_id, action, old_values, new_values)
  select 'attendance_alerts', id, null, 'attendance_alert_auto_resolved',
    jsonb_build_object('status', previous_status, 'resolution_notes', previous_notes),
    jsonb_build_object('status', 'resolved', 'resolution_notes', resolution_notes)
  from resolved;
end;
$$;

revoke all on function public.auto_resolve_past_attendance_alerts() from public, anon, authenticated;

commit;
