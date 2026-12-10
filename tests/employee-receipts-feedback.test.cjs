const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

function setup({ saveError = null, historyError = false } = {}) {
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
      fetchEmployeeReceipts: async () => {
        fetchCount++;
        if (historyError && fetchCount > 1) throw new Error('histórico indisponível');
        return [];
      },
      receiptDate: (value) => value,
      receiptMoney: () => 'R$ 150,00',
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
  return { render, find, submit, scrolled, focused };
}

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
  const app = setup({ historyError: true });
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
