-- Apply after hour_settlements.sql, first in a test database.
begin;

create function public.employee_pending_hours_data()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  employee_row public.employees%rowtype;
  employee_count integer;
  punches jsonb;
  settlements jsonb;
begin
  if auth.uid() is null or (select public.app_current_role()) is distinct from 'funcionario' then
    raise exception 'Somente funcionários ativos podem consultar suas horas pendentes.';
  end if;
  select count(*) into employee_count from public.employees
    where user_id = auth.uid() and company_id = (select public.app_current_company_id());
  if employee_count <> 1 then
    raise exception 'Não foi possível identificar seu cadastro de funcionário.';
  end if;
  select * into employee_row from public.employees
    where user_id = auth.uid() and company_id = (select public.app_current_company_id());
  if employee_row.modalidade not in ('diarista', 'mensalista') or employee_row.modalidade is null then
    raise exception 'Solicite ao administrador que defina sua modalidade de trabalho.';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', id, 'type', event_type, 'recordedAt', recorded_at, 'status', status,
    'workSessionId', work_session_id, 'startsNewShift', starts_new_shift
  ) order by recorded_at, id), '[]'::jsonb) into punches
    from public.attendance_records
    where company_id = employee_row.company_id and employee_id = employee_row.id;
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', id, 'employee_id', employee_id, 'period_start', period_start,
    'period_end', period_end, 'total_minutes', total_minutes, 'snapshot', snapshot,
    'created_at', created_at, 'cancelled_at', cancelled_at, 'cancellation_reason', cancellation_reason
  ) order by created_at, id), '[]'::jsonb) into settlements
    from public.hour_settlements
    where company_id = employee_row.company_id and employee_id = employee_row.id
      and cancelled_at is null;
  return jsonb_build_object(
    'employee', jsonb_build_object('id', employee_row.id, 'modalidade', employee_row.modalidade,
      'shift', employee_row.jornada, 'saturdayUntilNoon', employee_row.sabado_ate_meio_dia),
    'punches', punches, 'settlements', settlements
  );
end;
$$;

revoke all on function public.employee_pending_hours_data() from public, anon;
grant execute on function public.employee_pending_hours_data() to authenticated;
commit;
