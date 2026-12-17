const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

function compile(file, dependencies) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const context = { exports: {}, Intl, Date, Error, Map, Set,
    crypto: { randomUUID: () => 'settlement-1' },
    window: { confirm: () => true },
    require: (name) => {
      if (!(name in dependencies)) throw new Error(`Unexpected dependency: ${name}`);
      return dependencies[name];
    },
  };
  vm.runInNewContext(code, context);
  return context.exports;
}

test('individual report registers and cancels an audited settlement without changing punches', async () => {
  const time = compile('lib/attendance-time.ts', {});
  const worked = compile('lib/attendance-worked.ts', { './attendance-time': time });
  const overtime = compile('lib/attendance-overtime.ts', { './attendance-time': time, './attendance-worked': worked });
  const settlementLib = compile('lib/hour-settlements.ts', {
    './attendance-time': time, './attendance-worked': worked, './attendance-overtime': overtime,
  });
  const rows = [
    { id: 'entry', event_type: 'entrada', recorded_at: '2026-11-10T11:00:00Z', status: 'pending', starts_new_shift: false, work_session_id: null },
    { id: 'exit', event_type: 'saida', recorded_at: '2026-11-10T13:00:00Z', status: 'confirmed', starts_new_shift: false, work_session_id: null },
  ];
  const original = JSON.stringify(rows);
  const settlements = [];
  const client = {
    from(table) {
      const builder = {
        select() { return this; }, eq() { return this; }, order() { return this; },
        async single() { return { data: { id: 'employee', modalidade: 'diarista', jornada: null, sabado_ate_meio_dia: false }, error: null }; },
        async range() { return { data: table === 'attendance_records' ? rows : settlements, error: null }; },
      };
      return builder;
    },
    async rpc(name, args) {
      if (name === 'hour_settlement_fingerprint') return { data: 'fingerprint', error: null };
      if (name === 'create_hour_settlement') {
        settlements.push({ id: args.p_id, employee_id: args.p_employee_id, period_start: args.p_start,
          period_end: args.p_end, snapshot: args.p_snapshot, total_minutes: 120, cancelled_at: null });
      } else if (name === 'cancel_hour_settlement') {
        const item = settlements.find((entry) => entry.id === args.p_id);
        item.cancelled_at = '2026-12-01';
        item.cancellation_reason = args.p_reason;
      } else throw new Error(`Unexpected RPC: ${name}`);
      return { data: null, error: null };
    },
  };
  const slots = [];
  let index = 0;
  let effects = [];
  const react = {
    useState(initial) {
      const i = index++;
      if (!(i in slots)) slots[i] = initial;
      return [slots[i], (value) => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; }];
    },
    useRef(initial) { const i = index++; if (!(i in slots)) slots[i] = { current: initial }; return slots[i]; },
    useCallback(callback, deps) {
      const i = index++;
      if (!slots[i] || deps.some((value, j) => value !== slots[i].deps[j])) slots[i] = { deps, callback };
      return slots[i].callback;
    },
    useEffect(effect, deps) {
      const i = index++;
      if (!slots[i] || deps.some((value, j) => value !== slots[i][j])) { slots[i] = deps; effects.push(effect); }
    },
  };
  const jsx = (type, props) => ({ type, props: props || {} });
  const Component = compile('components/HourSettlements.tsx', {
    react, 'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'fragment' },
    '@/lib/attendance-overtime': overtime, '@/lib/hour-settlements': settlementLib, '@/lib/supabase': { supabase: client },
  }).default;
  let tree;
  function render() {
    index = 0; effects = [];
    tree = Component({ companyId: 'company', employeeId: 'employee', employeeName: 'Ana', from: '2026-11-10', to: '2026-11-10' });
    effects.forEach((effect) => effect());
  }
  function find(predicate) {
    let result;
    function walk(node) {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) return node.forEach(walk);
      if (!result && predicate(node)) result = node;
      walk(node.props?.children);
    }
    walk(tree);
    assert.ok(result, 'Expected element was not rendered');
    return result;
  }
  render();
  await new Promise((resolve) => setImmediate(resolve));
  render();
  assert.equal(find((node) => node.type === 'button' && node.props.children === 'Marcar período como acertado').props.disabled, false);
  await find((node) => node.type === 'button' && node.props.children === 'Marcar período como acertado').props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  render();
  assert.equal(settlements.length, 1);
  assert.equal(settlements[0].snapshot.shifts[0].minutes, 120);
  assert.equal(find((node) => node.type === 'button' && node.props.children === 'Marcar período como acertado').props.disabled, true);
  find((node) => node.type === 'input').props.onChange({ target: { value: 'Erro no acerto' } });
  render();
  await find((node) => node.type === 'button' && node.props.children === 'Cancelar acerto').props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  render();
  assert.equal(settlements[0].cancellation_reason, 'Erro no acerto');
  assert.equal(find((node) => node.type === 'button' && node.props.children === 'Marcar período como acertado').props.disabled, false);
  assert.equal(JSON.stringify(rows), original);
});
