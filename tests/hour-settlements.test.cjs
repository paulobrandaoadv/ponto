const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

test('hour settlements require an admin, prevent overlapping or stale requests, and preserve audited cancellations', async () => {
  const db = new PGlite();
  const employee = '10000000-0000-0000-0000-000000000001';
  const id = '30000000-0000-0000-0000-000000000001';
  const other = '30000000-0000-0000-0000-000000000002';
  try {
    await db.exec(`
      create role anon nologin; create role authenticated nologin;
      create schema auth;
      create function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
      $$;
      create table companies (id uuid primary key);
      create table employees (id uuid primary key, company_id uuid, modalidade text, jornada text, sabado_ate_meio_dia boolean, user_id uuid);
      create table attendance_records (id uuid primary key, company_id uuid, employee_id uuid, event_type text,
        recorded_at timestamptz, status text, work_session_id uuid, starts_new_shift boolean);
      create table audit_logs (table_name text, record_id uuid, user_id uuid, action text, old_values jsonb, new_values jsonb);
      create function app_current_role() returns text language sql stable as $$ select current_setting('test.role', true) $$;
      create function app_current_company_id() returns uuid language sql stable as $$
        select '00000000-0000-0000-0000-000000000001'::uuid
      $$;
      insert into companies values ('00000000-0000-0000-0000-000000000001');
      insert into employees values ('${employee}', '00000000-0000-0000-0000-000000000001', 'diarista', null, false,
        '40000000-0000-0000-0000-000000000001');
      insert into employees values ('10000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000001',
        'diarista', null, false, '40000000-0000-0000-0000-000000000002');
      insert into attendance_records values ('20000000-0000-0000-0000-000000000001',
        '00000000-0000-0000-0000-000000000001', '${employee}', 'entrada', '2026-11-10T11:00:00Z', 'pending', null, false);
      insert into attendance_records values ('20000000-0000-0000-0000-000000000002',
        '00000000-0000-0000-0000-000000000001', '${employee}', 'saida', '2026-11-10T13:00:00Z', 'confirmed', null, false);
      select set_config('request.jwt.claim.sub', '40000000-0000-0000-0000-000000000001', false);
      select set_config('test.role', 'admin', false);
    `);
    await db.exec(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'hour_settlements.sql'), 'utf8'));
    await db.exec(fs.readFileSync(path.join(__dirname, '..', 'supabase', 'employee_pending_hours.sql'), 'utf8'));
    await db.exec('set role anon');
    await assert.rejects(db.query('select employee_pending_hours_data()'), /permission denied/);
    await db.exec('reset role');
    const fingerprint = (await db.query('select hour_settlement_fingerprint($1) as value', [employee])).rows[0].value;
    const snapshot = { modality: 'diarista', schedule: '', saturdayUntilNoon: false,
      punches: [{ id: '20000000-0000-0000-0000-000000000001', type: 'entrada', recordedAt: '2026-11-10T11:00:00Z',
        status: 'pending', startsNewShift: false, workSessionId: null },
      { id: '20000000-0000-0000-0000-000000000002', type: 'saida', recordedAt: '2026-11-10T13:00:00Z',
        status: 'confirmed', startsNewShift: false, workSessionId: null }],
      shifts: [{ entryId: '20000000-0000-0000-0000-000000000001', date: '2026-11-10', minutes: 120 }] };
    const params = [id, employee, '2026-11-10', '2026-11-11', JSON.stringify(snapshot), fingerprint];
    const create = 'select (create_hour_settlement($1,$2,$3,$4,$5::jsonb,$6)).id';
    await db.exec("select set_config('test.role', 'funcionario', false)");
    await assert.rejects(db.query(create, params), /Somente administradores/);
    await db.exec("select set_config('test.role', 'admin', false)");
    await assert.rejects(db.query(create, [other, employee, '2026-11-10', '2026-11-11',
      JSON.stringify({ ...snapshot, punches: [] }), fingerprint]), /marcações não correspondem/);
    assert.equal((await db.query(create, params)).rows[0].id, id);
    assert.equal((await db.query(create, params)).rows[0].id, id);
    await assert.rejects(db.query('select employee_pending_hours_data()'), /Somente funcionários/);
    await db.exec("select set_config('test.role', 'funcionario', false)");
    await db.exec('set role authenticated');
    const ownData = (await db.query('select employee_pending_hours_data() as data')).rows[0].data;
    assert.equal(ownData.employee.id, employee);
    assert.equal(ownData.punches.length, 2);
    assert.equal(ownData.settlements.length, 1);
    assert.equal((await db.query('select count(*)::int as n from hour_settlements')).rows[0].n, 0);
    await db.exec('reset role');
    const rawPunch = (await db.query(`select row_to_json(r) as value from
      (select recorded_at from attendance_records order by recorded_at limit 1) r`)).rows[0].value;
    assert.equal(ownData.punches[0].recordedAt, rawPunch.recorded_at);
    await db.exec("select set_config('request.jwt.claim.sub', '40000000-0000-0000-0000-000000000002', false)");
    const otherData = (await db.query('select employee_pending_hours_data() as data')).rows[0].data;
    assert.equal(otherData.punches.length, 0);
    assert.equal(otherData.settlements.length, 0);
    await db.exec("select set_config('request.jwt.claim.sub', '40000000-0000-0000-0000-000000000003', false)");
    await assert.rejects(db.query('select employee_pending_hours_data()'), /identificar seu cadastro/);
    await db.exec("select set_config('request.jwt.claim.sub', '40000000-0000-0000-0000-000000000001', false); select set_config('test.role', 'admin', false)");
    const updatedFingerprint = (await db.query('select hour_settlement_fingerprint($1) as value', [employee])).rows[0].value;
    await assert.rejects(db.query(create, [other, employee, '2026-11-10', '2026-11-11', JSON.stringify(snapshot), updatedFingerprint]), /sobre|acerto ativo/);
    await assert.rejects(db.query('select cancel_hour_settlement($1,$2)', [id, ' ']), /motivo/);
    await db.query('select cancel_hour_settlement($1,$2)', [id, 'Lançado por engano']);
    await db.exec("select set_config('test.role', 'funcionario', false)");
    assert.equal((await db.query('select employee_pending_hours_data() as data')).rows[0].data.settlements.length, 0);
    await db.exec("select set_config('test.role', 'admin', false)");
    assert.equal((await db.query('select cancellation_reason from hour_settlements where id=$1', [id])).rows[0].cancellation_reason, 'Lançado por engano');
    assert.deepEqual((await db.query('select action from audit_logs order by action')).rows.map((row) => row.action),
      ['hours_settled', 'hours_settlement_cancelled']);
    const fingerprintAfterCancel = (await db.query('select hour_settlement_fingerprint($1) as value', [employee])).rows[0].value;
    await db.exec("update attendance_records set status = 'confirmed'");
    await assert.rejects(db.query(create, [other, employee, '2026-11-10', '2026-11-11', JSON.stringify(snapshot), fingerprintAfterCancel]),
      /marcações, o cadastro ou os acertos mudaram/);
    assert.equal((await db.query('select count(*)::int as n from attendance_records')).rows[0].n, 2);
  } finally {
    await db.close();
  }
});
