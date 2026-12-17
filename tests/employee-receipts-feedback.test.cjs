const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

function setup({ saveError = null, historyError = false, historyErrorAfter = 1, history = [] } = {}) {
  const slots = [];
  let index = 0;
  let effects = [];
  let fetchCount = 0;
  const scrolled = [];
  const focused = [];
  const receipt = {
    id: 'receipt-1', company_id: 'company', employee_id: 'employee',
    employee_name: 'Ana', employee_cpf: '123', employer_name: 'Empresa',
    employer_cnpj: null, receipt_type: 'advance', amount_cents: 15000,
    receipt_date: '2026-12-09', location: 'Mundo Novo/MS', notes: null,
    cancelled_at: null, cancellation_reason: null,
  };
  const react = {
    useState(initial) {
      const i = index++;
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
      return [slots[i], (value) => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; }];
    },
    useRef(initial) {
      const i = index++;
      if (!(i in slots)) slots[i] = { current: initial };
      return slots[i];
    },
    useEffect(effect, deps) {
      const i = index++;
      if (!slots[i] || deps.some((value, j) => value !== slots[i][j])) {
        slots[i] = deps;
        effects.push(effect);
      }
    },
    useCallback(callback) { index++; return callback; },
  };
  const jsx = (type, props) => ({ type, props: props || {} });
  const modules = {
    react,
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'fragment' },
    '@/lib/attendance-time': { attendanceDate: () => '2026-12-09' },
    '@/lib/cpf': { displayCpf: (value) => value },
    '@/lib/employee-receipts': {
      fetchEmployeeReceipts: async (_companyId, filters) => {
        fetchCount++;
        if (historyError && fetchCount > historyErrorAfter) throw new Error('histórico indisponível');
        return history.filter((item) =>
          (!filters.employeeId || item.employee_id === filters.employeeId)
          && (!filters.from || item.receipt_date >= filters.from)
          && (!filters.to || item.receipt_date <= filters.to));
      },
      receiptDate: (value) => value,
      receiptMoney: (value) => new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(value / 100),
    },
    '@/lib/money-words': { receiptMoneyWords: () => 'cento e cinquenta reais' },
    '@/lib/report-payment': { parseHourlyRateCents: (value) => value === '150' ? 15000 : null },
    '@/lib/supabase': { supabase: { rpc: async () => ({ data: saveError ? null : receipt, error: saveError }) } },
  };
  const source = fs.readFileSync(path.join(__dirname, '..', 'components', 'EmployeeReceipts.tsx'), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const context = {
    exports: {}, Date, Error, Map, crypto: { randomUUID: () => 'request-1' },
    require: (name) => {
      if (!(name in modules)) throw new Error(`Unexpected dependency: ${name}`);
      return modules[name];
    },
  };
  vm.runInNewContext(compiled, context);
  const Component = context.exports.default;
  let tree;
  function walk(node, visit) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach((child) => walk(child, visit));
    visit(node);
    walk(node.props?.children, visit);
  }
  function render() {
    index = 0;
    effects = [];
    tree = Component({ companyId: 'company', employees: [{ id: 'employee', name: 'Ana', cpf: '123' }] });
    walk(tree, (node) => {
      if (node.props.ref) node.props.ref.current = {
        scrollIntoView: () => scrolled.push(node.type),
        focus: () => focused.push(node.type),
      };
    });
    effects.forEach((effect) => effect());
  }
  function find(predicate) {
    let result;
    walk(tree, (node) => { if (!result && predicate(node)) result = node; });
    assert.ok(result, 'Expected element was not rendered');
    return result;
  }
  async function submit() {
    find((node) => node.props.id === 'receipt-employee').props.onChange({ target: { value: 'employee' } });
    find((node) => node.props.id === 'receipt-amount').props.onChange({ target: { value: '150' } });
    render();
    await find((node) => node.type === 'form').props.onSubmit({ preventDefault() {} });
    render();
  }
  render();
  async function filter(employeeId, from, to) {
    find((node) => node.props.id === 'receipt-filter-employee').props.onChange({ target: { value: employeeId } });
    find((node) => node.props.id === 'receipt-filter-from').props.onChange({ target: { value: from } });
    find((node) => node.props.id === 'receipt-filter-to').props.onChange({ target: { value: to } });
    render();
    await find((node) => node.type === 'form' && node.props.children?.[1]?.props?.children === 'Filtrar')
      .props.onSubmit({ preventDefault() {} });
    render();
  }
  function summary() {
    const node = find((item) => item.props['aria-label'] === 'Totais dos recibos exibidos');
    const text = [];
    walk(node, (item) => {
      if (Array.isArray(item.props?.children)) {
        text.push(...item.props.children.filter((child) => typeof child === 'string'));
      } else if (typeof item.props?.children === 'string') {
        text.push(item.props.children);
      }
    });
    return text.join(' ');
  }
  return { render, find, submit, filter, summary, scrolled, focused, fetchCount: () => fetchCount };
}

test('history remains hidden until filtering, including after creating a receipt', async () => {
  const app = setup({ history: [{ id: '1', employee_id: 'employee', employee_name: 'Ana',
    receipt_type: 'advance', amount_cents: 15000, receipt_date: '2026-12-09', cancelled_at: null }] });
  await Promise.resolve();
  app.render();
  assert.throws(() => app.find((node) => node.props.className === 'table-wrap'), /Expected element/);
  assert.throws(() => app.summary(), /Expected element/);
  await app.submit();
  assert.equal(app.fetchCount(), 1);
  assert.throws(() => app.find((node) => node.props.className === 'table-wrap'), /Expected element/);
  app.find((node) => node.type === 'article' && node.props.className === 'receipt-print');
  await app.filter('', '', '');
  app.find((node) => node.props.className === 'table-wrap');
  assert.match(app.summary(), /vale:\s*R\$\s*150,00/);
});

test('after saving, opens the receipt and shows a success message at the focused preview', async () => {
  const app = setup();
  await app.submit();
  assert.equal(app.find((node) => node.props.role === 'status').props.children,
    'Recibo registrado com sucesso. Confira os dados e imprima ou salve em PDF.');
  app.find((node) => node.type === 'article' && node.props.className === 'receipt-print');
  assert.equal(app.find((node) => node.props.className === 'receipt-signature').props.children[2], 'Ana');
  assert.deepEqual(app.scrolled, ['h3']);
  assert.deepEqual(app.focused, ['h3']);
});

test('a history refresh failure remains visible beside the successfully saved receipt', async () => {
  const app = setup({ historyError: true, historyErrorAfter: 2 });
  await app.filter('', '', '');
  await app.submit();
  assert.match(app.find((node) => node.props.role === 'alert').props.children, /recibo foi registrado.*histórico não foi atualizado/);
  assert.deepEqual(app.scrolled, ['h3']);
});

test('a failed save shows and focuses the error without opening a receipt', async () => {
  const app = setup({ saveError: { message: 'erro de conexão' } });
  await app.submit();
  assert.match(app.find((node) => node.props.role === 'alert').props.children, /erro de conexão.*confira o histórico/);
  assert.deepEqual(app.scrolled, ['div']);
  assert.deepEqual(app.focused, ['div']);
});

test('refreshing after a receipt is saved keeps the last applied filters', async () => {
  const history = [
    { id: '1', employee_id: 'employee', employee_name: 'Ana', receipt_type: 'advance', amount_cents: 15000, receipt_date: '2026-12-02', cancelled_at: null },
    { id: '2', employee_id: 'employee', employee_name: 'Ana', receipt_type: 'advance', amount_cents: 30000, receipt_date: '2026-11-02', cancelled_at: null },
  ];
  const app = setup({ history });
  await app.filter('employee', '2026-12-01', '2026-12-31');
  app.find((node) => node.props.id === 'receipt-filter-from').props.onChange({ target: { value: '2026-11-01' } });
  app.render();
  await app.submit();
  assert.match(app.summary(), /vale:\s*R\$\s*150,00/);
});

test('history totals follow the applied period and employee filters and exclude cancelled receipts', async () => {
  const history = [
    { id: '1', employee_id: 'employee', employee_name: 'Ana', receipt_type: 'payment', amount_cents: 10050, receipt_date: '2026-12-01', cancelled_at: null },
    { id: '2', employee_id: 'employee', employee_name: 'Ana', receipt_type: 'advance', amount_cents: 2550, receipt_date: '2026-12-02', cancelled_at: null },
    { id: '3', employee_id: 'employee', employee_name: 'Ana', receipt_type: 'advance', amount_cents: 99900, receipt_date: '2026-12-02', cancelled_at: '2026-12-03' },
    { id: '4', employee_id: 'other', employee_name: 'Bia', receipt_type: 'payment', amount_cents: 20000, receipt_date: '2026-12-02', cancelled_at: null },
    { id: '5', employee_id: 'employee', employee_name: 'Ana', receipt_type: 'advance', amount_cents: 5000, receipt_date: '2026-11-30', cancelled_at: null },
  ];
  const app = setup({ history });
  await Promise.resolve();
  app.render();
  await app.filter('', '2026-12-01', '2026-12-02');
  assert.match(app.summary(), /pagamento:\s*R\$\s*300,50/);
  assert.match(app.summary(), /vale:\s*R\$\s*25,50/);
  await app.filter('employee', '2026-12-01', '2026-12-02');
  assert.match(app.summary(), /pagamento:\s*R\$\s*100,50/);
  assert.match(app.summary(), /vale:\s*R\$\s*25,50/);
  await app.filter('employee', '2026-12-03', '2026-12-03');
  assert.match(app.summary(), /pagamento:\s*R\$\s*0,00/);
  assert.match(app.summary(), /vale:\s*R\$\s*0,00/);
});

test('does not present totals when the history filter fails', async () => {
  const app = setup({ historyError: true });
  await Promise.resolve();
  app.render();
  await app.filter('', '2026-12-01', '2026-12-02');
  assert.throws(() => app.summary(), /Expected element was not rendered/);
  assert.match(app.find((node) => node.props.role === 'alert').props.children, /histórico indisponível/);
});
