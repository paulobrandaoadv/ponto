-- Apply after restart_incomplete_shift.sql.
-- New-day entries split non-overnight open sessions and leave the old session for review.
begin;

create or replace function public.employee_has_overnight_schedule(p_employee_id uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  employee_schedule text;
  schedule_times text[];
begin
  select jornada into employee_schedule
  from public.employees
  where id = p_employee_id;
  if employee_schedule is null then
    return false;
  end if;

  select array_agg(matches[1] order by ordinality)
  into schedule_times
  from regexp_matches(employee_schedule, '(([01][0-9]|2[0-3]):[0-5][0-9])', 'g')
    with ordinality as parsed(matches, ordinality);

  return coalesce(
    array_length(schedule_times, 1) >= 2
      and schedule_times[1]::time > schedule_times[array_length(schedule_times, 1)]::time,
    false
  );
end;
$$;

revoke all on function public.employee_has_overnight_schedule(uuid) from public, anon, authenticated;

create or replace function public.start_new_day_attendance_session()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  previous_session public.work_sessions%rowtype;
  new_session_id uuid;
begin
  if auth.uid() is null or not (select public.app_is_company_manager())
    or new.status = 'rejected' or new.event_type <> 'entrada' then
    return new;
  end if;

  perform pg_advisory_xact_lock(hashtextextended(new.employee_id::text, 0));
  select * into previous_session
  from public.work_sessions
  where employee_id = new.employee_id and company_id = new.company_id and status = 'open'
  order by started_at desc
  limit 1
  for update;
  if not found
    or (new.work_session_id is not null and new.work_session_id <> previous_session.id)
    or (previous_session.started_at at time zone 'America/Campo_Grande')::date
      >= (new.recorded_at at time zone 'America/Campo_Grande')::date
    or public.employee_has_overnight_schedule(new.employee_id) then
    return new;
  end if;

  update public.work_sessions
  set status = 'needs_review', updated_at = now()
  where id = previous_session.id;
  insert into public.audit_logs (table_name, record_id, user_id, action, old_values, new_values)
  values (
    'work_sessions', previous_session.id, auth.uid(), 'attendance_shift_needs_review',
    jsonb_build_object('status', previous_session.status, 'ended_at', previous_session.ended_at),
    jsonb_build_object('status', 'needs_review', 'new_entry_at', new.recorded_at)
  );

  insert into public.work_sessions (employee_id, company_id, started_at)
  values (new.employee_id, new.company_id, new.recorded_at)
  returning id into new_session_id;
  new.work_session_id := new_session_id;
  new.starts_new_shift := true;
  new.previous_work_session_id := previous_session.id;
  return new;
end;
$$;

revoke all on function public.start_new_day_attendance_session() from public, anon, authenticated;
drop trigger if exists attendance_zz_start_new_day_session on public.attendance_records;
create trigger attendance_zz_start_new_day_session
  before insert on public.attendance_records
  for each row execute function public.start_new_day_attendance_session();

create or replace function public.create_new_day_unfinished_shift_alert()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if auth.uid() is null or not (select public.app_is_company_manager())
    or not new.starts_new_shift or new.previous_work_session_id is null then
    return new;
  end if;

  insert into public.attendance_alerts (
    company_id, employee_id, work_session_id, attendance_record_id,
    alert_type, severity, description
  ) values (
    new.company_id, new.employee_id, new.previous_work_session_id, new.id,
    'unfinished_shift', 'critical',
    'Nova entrada registrada em outra data. Confira e regularize a jornada anterior incompleta.'
  ) on conflict do nothing;
  return new;
end;
$$;

revoke all on function public.create_new_day_unfinished_shift_alert() from public, anon, authenticated;
drop trigger if exists attendance_zzz_new_day_unfinished_alert on public.attendance_records;
create trigger attendance_zzz_new_day_unfinished_alert
  after insert on public.attendance_records
  for each row execute function public.create_new_day_unfinished_shift_alert();

commit;
