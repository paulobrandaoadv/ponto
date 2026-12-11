const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

test('separates incomplete shifts, preserves corrections, and supports facial and overnight punches', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon nologin; create role authenticated nologin;
      create schema auth; create table auth.users (id uuid primary key);
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
      $$;
      create table companies (id uuid primary key);
      create table employees (id uuid primary key, company_id uuid, user_id uuid, status text, jornada text);
      create table attendance_records (id uuid primary key default gen_random_uuid(), employee_id uuid, company_id uuid,
        event_type text, recorded_at timestamptz, status text, source text, timezone text, location text, notes text,
        recorded_by uuid, latitude double precision, longitude double precision, accuracy double precision);
      create table audit_logs (table_name text, record_id uuid, user_id uuid, action text, old_values jsonb, new_values jsonb);
      create function app_current_role() returns text language sql stable as $$
        select current_setting('test.role', true)
      $$;
      create function app_current_company_id() returns uuid language sql stable as $$
        select '00000000-0000-0000-0000-000000000001'::uuid
      $$;
      create function app_is_company_manager() returns boolean language sql stable as $$
        select current_setting('test.role', true) in ('admin','gestor')
      $$;
      create table face_auth_challenges(id uuid, user_id uuid, company_id uuid, used_at timestamptz, expires_at timestamptz);
      insert into companies values ('00000000-0000-0000-0000-000000000001');
      insert into employees values ('10000000-0000-0000-0000-000000000001',
        '00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', 'ativo', null);
      select set_config('request.jwt.claim.sub', '20000000-0000-0000-0000-000000000001', false);
      select set_config('test.role', 'admin', false);
    `);
    for (const file of ['continuous_work_sessions.sql', 'block_duplicate_employee_entry.sql', 'reconcile_late_attendance.sql']) {
      await db.exec(fs.readFileSync(path.join(__dirname, '..', 'supabase', file), 'utf8'));
    }
    await db.exec('alter table attendance_alert_settings add column auto_resolve_daily boolean not null default false');
    const migration = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'restart_incomplete_shift.sql'), 'utf8');
    await db.exec(migration);
    await db.exec(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'reconcile_late_attendance.sql'), 'utf8'));
    await db.exec(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'new_day_attendance.sql'), 'utf8'));
    await db.exec(`
      insert into attendance_records(employee_id,company_id,event_type,recorded_at,status,source)
      values ('10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001',
        'entrada', now()-interval '1 day','confirmed','web');
      insert into attendance_records(employee_id,company_id,event_type,recorded_at,status,source)
      values ('10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001',
        'saida_almoco', now()-interval '20 hours','confirmed','web');
      select set_config('test.role', 'funcionario', false);
    `);
    const previous = (await db.query("select id from work_sessions where status='open'")).rows[0].id;
    await assert.rejects(db.query(`select record_own_attendance(null,null,-20,-54,5,
      '30000000-0000-0000-0000-000000000001','entrada')`), /jornada aberta/);
    const args = [previous, '30000000-0000-0000-0000-000000000002', null, null, -20, -54, 5, null];
    await assert.rejects(db.query('select record_new_shift_after_incomplete($1,$2,$3,$4,$5,$6,$7,$8)', [
      previous, '30000000-0000-0000-0000-000000000004', null, null, 100, -54, 5, null
    ]), /localização GPS/);
    assert.deepEqual((await db.query('select status from work_sessions order by started_at')).rows.map(row => row.status), ['open']);
    const entry = (await db.query('select record_new_shift_after_incomplete($1,$2,$3,$4,$5,$6,$7,$8) as id', args)).rows[0].id;
    assert.equal((await db.query('select record_new_shift_after_incomplete($1,$2,$3,$4,$5,$6,$7,$8) as id', args)).rows[0].id, entry);
    await assert.rejects(db.query('select record_new_shift_after_incomplete($1,$2,$3,$4,$5,$6,$7,$8)', [
      previous, '30000000-0000-0000-0000-000000000005', null, null, -20, -54, 5, null
    ]), /jornada anterior foi alterada/);
    assert.deepEqual((await db.query('select status from work_sessions order by started_at')).rows.map(row => row.status), ['needs_review', 'open']);
    const recorded = (await db.query('select starts_new_shift,previous_work_session_id,work_session_id from attendance_records where id=$1', [entry])).rows[0];
    assert.equal(recorded.starts_new_shift, true);
    assert.equal(recorded.previous_work_session_id, previous);
    assert.notEqual(recorded.work_session_id, previous);
    assert.equal((await db.query("select count(*)::int as n from attendance_alerts where alert_type='unfinished_shift'")).rows[0].n, 1);
    await db.exec(`
      insert into attendance_alert_settings(company_id,auto_resolve_daily)
      values ('00000000-0000-0000-0000-000000000001',true)
      on conflict(company_id) do update set auto_resolve_daily=true;
      update attendance_alerts set created_at=now()-interval '2 days';
      select auto_resolve_past_attendance_alerts();
    `);
    assert.equal((await db.query("select status from attendance_alerts where alert_type='unfinished_shift'")).rows[0].status, 'pending');
    await db.exec("select set_config('test.role', 'admin', false)");
    const lateExit = (await db.query(`insert into attendance_records(employee_id,company_id,event_type,recorded_at,status,source)
      values ('10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001',
        'saida', now()-interval '16 hours','confirmed','web') returning id, work_session_id`)).rows[0];
    assert.equal(lateExit.work_session_id, previous);
    assert.deepEqual((await db.query('select status from work_sessions order by started_at')).rows.map(row => row.status), ['needs_review', 'open']);
    const lateReturn = (await db.query(`insert into attendance_records(employee_id,company_id,event_type,recorded_at,status,source)
      values ('10000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000001',
        'retorno_almoco', now()-interval '18 hours','confirmed','web') returning id, work_session_id`)).rows[0];
    assert.equal(lateReturn.work_session_id, previous);
    assert.deepEqual((await db.query('select status from work_sessions order by started_at')).rows.map(row => row.status), ['closed', 'open']);
    await db.exec("select set_config('test.role', 'funcionario', false)");
    const newExit = (await db.query(`select record_own_attendance(null,null,-20,-54,5,
      '30000000-0000-0000-0000-000000000003','saida') as id`)).rows[0].id;
    assert.equal((await db.query('select work_session_id from attendance_records where id=$1', [newExit])).rows[0].work_session_id, recorded.work_session_id);
    await db.exec("select set_config('test.role', 'admin', false)");
    await db.query("update attendance_records set status='rejected' where id=$1", [lateReturn.id]);
    assert.deepEqual((await db.query('select status from work_sessions order by started_at')).rows.map(row => row.status), ['needs_review', 'closed']);
    await db.exec(`
      insert into employees values ('10000000-0000-0000-0000-000000000002',
        '00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000002', 'ativo', null);
      insert into attendance_records(employee_id,company_id,event_type,recorded_at,status,source)
      values ('10000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000001',
        'entrada', (date_trunc('day',now() at time zone 'America/Campo_Grande')
          at time zone 'America/Campo_Grande')-interval '1 hour','confirmed','web');
      select set_config('request.jwt.claim.sub', '20000000-0000-0000-0000-000000000002', false);
      select set_config('test.role', 'funcionario', false);
    `);
    await db.query(`select record_own_attendance(null,null,-20,-54,5,
      '30000000-0000-0000-0000-000000000006','saida')`);
    assert.equal((await db.query("select status from work_sessions where employee_id='10000000-0000-0000-0000-000000000002'")).rows[0].status, 'closed');
    await db.exec(`
      select set_config('test.role', 'admin', false);
      insert into attendance_records(employee_id,company_id,event_type,recorded_at,status,source)
      values ('10000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000001',
        'entrada', now(),'confirmed','web');
      select set_config('test.role', 'funcionario', false);
      insert into face_auth_challenges values ('40000000-0000-0000-0000-000000000001',
        '20000000-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000001',
        null,now()+interval '10 minutes');
    `);
    const facePrevious = (await db.query("select id from work_sessions where employee_id='10000000-0000-0000-0000-000000000002' and status='open'")).rows[0].id;
    const faceArgs = [facePrevious, '30000000-0000-0000-0000-000000000007', null, null, -20, -54, 5, '40000000-0000-0000-0000-000000000001'];
    const faceEntry = (await db.query('select record_new_shift_after_incomplete($1,$2,$3,$4,$5,$6,$7,$8) as id', faceArgs)).rows[0].id;
    const facePunch = (await db.query('select source,work_session_id from attendance_records where id=$1', [faceEntry])).rows[0];
    assert.equal(facePunch.source, 'web_face');
    assert.notEqual((await db.query('select used_at from face_auth_challenges where id=$1', [faceArgs[7]])).rows[0].used_at, null);
    await assert.rejects(db.query('select record_new_shift_after_incomplete($1,$2,$3,$4,$5,$6,$7,$8)', [
      facePunch.work_session_id, '30000000-0000-0000-0000-000000000008',
      null, null, -20, -54, 5, faceArgs[7]
    ]), /verificação facial é inválida/);
    assert.equal((await db.query('select status from work_sessions where id=$1', [facePunch.work_session_id])).rows[0].status, 'open');
    await db.exec("select set_config('test.role', 'admin', false)");
    await db.query("update attendance_records set status='rejected' where id=$1", [faceEntry]);
    await db.exec("select set_config('test.role', 'funcionario', false)");
    const replacementEntry = (await db.query(`select record_own_attendance(null,null,-20,-54,5,
      '30000000-0000-0000-0000-000000000010','entrada') as id`)).rows[0].id;
    const replacement = (await db.query('select work_session_id from attendance_records where id=$1', [replacementEntry])).rows[0];
    assert.ok(replacement.work_session_id);
    assert.notEqual(replacement.work_session_id, facePrevious);
    assert.equal((await db.query('select status from work_sessions where id=$1', [facePrevious])).rows[0].status, 'needs_review');

    await db.exec(`
      select set_config('test.role', 'admin', false);
      insert into employees values ('10000000-0000-0000-0000-000000000003',
        '00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000003', 'ativo', null);
      insert into attendance_records(employee_id,company_id,event_type,recorded_at,status,source)
      values ('10000000-0000-0000-0000-000000000003','00000000-0000-0000-0000-000000000001',
        'entrada', now()+interval '1 minute','confirmed','web');
      select set_config('request.jwt.claim.sub', '20000000-0000-0000-0000-000000000003', false);
      select set_config('test.role', 'funcionario', false);
    `);
    await assert.rejects(db.query(`select record_own_attendance(null,null,-20,-54,5,
      '30000000-0000-0000-0000-000000000009','saida')`), /horário da marcação não é posterior/);
    assert.equal((await db.query("select status from work_sessions where employee_id='10000000-0000-0000-0000-000000000003'")).rows[0].status, 'open');

    await db.exec(`
      select set_config('test.role', 'admin', false);
      insert into employees values ('10000000-0000-0000-0000-000000000004',
        '00000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000004', 'ativo', null);
      insert into attendance_records(id,employee_id,company_id,event_type,recorded_at,status,source)
      values ('50000000-0000-0000-0000-000000000001','10000000-0000-0000-0000-000000000004',
        '00000000-0000-0000-0000-000000000001','entrada',now()-interval '12 hours','pending','web_face');
      update attendance_records set status='rejected' where id='50000000-0000-0000-0000-000000000001';
      insert into attendance_records(employee_id,company_id,event_type,recorded_at,status,source)
      values ('10000000-0000-0000-0000-000000000004','00000000-0000-0000-0000-000000000001',
        'entrada',now()-interval '14 hours','confirmed','web');
      select set_config('request.jwt.claim.sub', '20000000-0000-0000-0000-000000000004', false);
      select set_config('test.role', 'funcionario', false);
      insert into attendance_records(employee_id,company_id,event_type,recorded_at,status,source)
      values ('10000000-0000-0000-0000-000000000004','00000000-0000-0000-0000-000000000001',
        'saida_almoco',now()-interval '10 hours','confirmed','web_face');
      insert into attendance_records(id,employee_id,company_id,event_type,recorded_at,status,source)
      values ('50000000-0000-0000-0000-000000000002','10000000-0000-0000-0000-000000000004',
        '00000000-0000-0000-0000-000000000001','saida',now()-interval '1 hour','confirmed','web_face');
    `);
    assert.equal((await db.query("select work_session_id from attendance_records where id='50000000-0000-0000-0000-000000000002'")).rows[0].work_session_id, null);
    await db.exec(`
      select set_config('test.role', 'admin', false);
      insert into attendance_records(employee_id,company_id,event_type,recorded_at,status,source)
      values ('10000000-0000-0000-0000-000000000004','00000000-0000-0000-0000-000000000001',
        'retorno_almoco',now()-interval '8 hours','confirmed','web');
    `);
    const reconciled = (await db.query(`
      select s.id,s.status,s.ended_at,r.work_session_id,r.status as exit_status
      from work_sessions s join attendance_records r on r.id='50000000-0000-0000-0000-000000000002'
      join attendance_records entry on entry.work_session_id=s.id and entry.event_type='entrada' and entry.status='confirmed'
      where s.employee_id='10000000-0000-0000-0000-000000000004'
    `)).rows[0];
    assert.equal(reconciled.status, 'closed');
    assert.ok(reconciled.ended_at);
    assert.equal(reconciled.work_session_id, reconciled.id);
    assert.equal(reconciled.exit_status, 'confirmed');
    assert.equal((await db.query("select status from attendance_records where id='50000000-0000-0000-0000-000000000001'")).rows[0].status, 'rejected');
    assert.equal((await db.query(`select count(*)::int as n from audit_logs
      where record_id='50000000-0000-0000-0000-000000000002' and action='attendance_session_reconciled'`)).rows[0].n, 1);

    await db.exec(`
      insert into employees(id,company_id,user_id,status,jornada) values
        ('10000000-0000-0000-0000-000000000005','00000000-0000-0000-0000-000000000001',
          '20000000-0000-0000-0000-000000000005','ativo','07:00-11:30|13:00-17:30'),
        ('10000000-0000-0000-0000-000000000006','00000000-0000-0000-0000-000000000001',
          '20000000-0000-0000-0000-000000000006','ativo','22:00-02:00|02:30-06:00'),
        ('10000000-0000-0000-0000-000000000007','00000000-0000-0000-0000-000000000001',
          '20000000-0000-0000-0000-000000000007','ativo','07:00-11:30|13:00-17:30');
      insert into attendance_records(employee_id,company_id,event_type,recorded_at,status,source)
      values ('10000000-0000-0000-0000-000000000005','00000000-0000-0000-0000-000000000001',
        'entrada',(date_trunc('day',now() at time zone 'America/Campo_Grande')
          at time zone 'America/Campo_Grande')-interval '1 day'+interval '8 hours','confirmed','web');
    `);
    const previousDaySession = (await db.query(`select id from work_sessions
      where employee_id='10000000-0000-0000-0000-000000000005' and status='open'`)).rows[0].id;
    const nextDayEntry = (await db.query(`insert into attendance_records(employee_id,company_id,event_type,recorded_at,status,source)
      values ('10000000-0000-0000-0000-000000000005','00000000-0000-0000-0000-000000000001',
        'entrada',(date_trunc('day',now() at time zone 'America/Campo_Grande')
          at time zone 'America/Campo_Grande')+interval '8 hours','pending','web')
      returning id,work_session_id,starts_new_shift,previous_work_session_id`)).rows[0];
    assert.notEqual(nextDayEntry.work_session_id, previousDaySession);
    assert.equal(nextDayEntry.starts_new_shift, true);
    assert.equal(nextDayEntry.previous_work_session_id, previousDaySession);
    assert.equal((await db.query('select status from work_sessions where id=$1', [previousDaySession])).rows[0].status, 'needs_review');
    assert.equal((await db.query(`select count(*)::int as n from attendance_alerts
      where work_session_id=$1 and attendance_record_id=$2 and alert_type='unfinished_shift'`,
    [previousDaySession, nextDayEntry.id])).rows[0].n, 1);
    const lateExitFromPreviousShift = (await db.query(`insert into attendance_records(employee_id,company_id,event_type,recorded_at,status,source)
      values ('10000000-0000-0000-0000-000000000005','00000000-0000-0000-0000-000000000001',
        'saida',(date_trunc('day',now() at time zone 'America/Campo_Grande')
          at time zone 'America/Campo_Grande')+interval '2 hours','confirmed','web')
      returning work_session_id`)).rows[0];
    assert.equal(lateExitFromPreviousShift.work_session_id, previousDaySession);
    assert.equal((await db.query('select status from work_sessions where id=$1', [previousDaySession])).rows[0].status, 'closed');

    await db.exec(`
      insert into attendance_records(employee_id,company_id,event_type,recorded_at,status,source)
      values ('10000000-0000-0000-0000-000000000007','00000000-0000-0000-0000-000000000001',
        'entrada',(date_trunc('day',now() at time zone 'America/Campo_Grande')
          at time zone 'America/Campo_Grande')-interval '1 day'+interval '7 hours','confirmed','web');
    `);
    const overnightEndingSession = (await db.query(`select id from work_sessions
      where employee_id='10000000-0000-0000-0000-000000000007' and status='open'`)).rows[0].id;
    const nextMorningExit = (await db.query(`insert into attendance_records(employee_id,company_id,event_type,recorded_at,status,source)
      values ('10000000-0000-0000-0000-000000000007','00000000-0000-0000-0000-000000000001',
        'saida',(date_trunc('day',now() at time zone 'America/Campo_Grande')
          at time zone 'America/Campo_Grande')+interval '2 hours','confirmed','web')
      returning id`)).rows[0];
    assert.equal((await db.query('select work_session_id from attendance_records where id=$1', [nextMorningExit.id])).rows[0].work_session_id, overnightEndingSession);
    assert.equal((await db.query('select status from work_sessions where id=$1', [overnightEndingSession])).rows[0].status, 'closed');

    await db.exec(`
      insert into attendance_records(employee_id,company_id,event_type,recorded_at,status,source)
      values ('10000000-0000-0000-0000-000000000006','00000000-0000-0000-0000-000000000001',
        'entrada',(date_trunc('day',now() at time zone 'America/Campo_Grande')
          at time zone 'America/Campo_Grande')-interval '1 day'+interval '22 hours','confirmed','web');
    `);
    const overnightSession = (await db.query(`select id from work_sessions
      where employee_id='10000000-0000-0000-0000-000000000006' and status='open'`)).rows[0].id;
    const overnightPunch = (await db.query(`insert into attendance_records(employee_id,company_id,event_type,recorded_at,status,source)
      values ('10000000-0000-0000-0000-000000000006','00000000-0000-0000-0000-000000000001',
        'saida_almoco',(date_trunc('day',now() at time zone 'America/Campo_Grande')
          at time zone 'America/Campo_Grande')+interval '2 hours','confirmed','web')
      returning id`)).rows[0];
    assert.equal((await db.query('select work_session_id from attendance_records where id=$1', [overnightPunch.id])).rows[0].work_session_id, overnightSession);
    assert.equal((await db.query('select status from work_sessions where id=$1', [overnightSession])).rows[0].status, 'open');
  } finally {
    await db.close();
  }
});
