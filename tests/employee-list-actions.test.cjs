const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'components', 'DashboardPage.tsx'), 'utf8');
const ast = ts.createSourceFile('DashboardPage.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let employeeRow;
function findRow(node) {
  if (ts.isJsxElement(node) && node.openingElement.tagName.getText(ast) === 'tr' &&
      node.getText(ast).includes('className="employee-action-menu"')) {
    employeeRow = node.getText(ast);
    return;
  }
  ts.forEachChild(node, findRow);
}
findRow(ast);
assert.ok(employeeRow, 'Employee row not found');
const code = ts.transpileModule(`exports.render = (employee) => (${employeeRow});`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

function render(employee, { enrolled = false } = {}) {
  let edited;
  const jsx = (type, props) => ({ type, props: props || {} });
  const context = {
    exports: {},
    require: (name) => {
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'fragment' };
      throw new Error(`Unexpected dependency: ${name}`);
    },
    displayCpf: (cpf) => cpf,
    displayShift: (shift) => shift,
    faceEnrolledEmployeeIds: new Set(enrolled ? [employee.id] : []),
    saving: false,
    resettingPasswordEmployeeId: '',
    linkingEmployeeId: '',
    employeeFormPanelRef: { current: null },
    setEditingEmployee: (value) => { edited = value; },
    setErrorMessage() {},
    setMessage() {},
  };
  vm.runInNewContext(code, context);
  const tree = context.exports.render(employee);
  const nodes = [];
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);
    nodes.push(node);
    walk(node.props?.children);
  }
  walk(tree);
  return { nodes, edited: () => edited };
}

const employee = {
  id: 'employee-1', name: 'Ana Silva', registrationCode: 'ANB-001',
  department: 'Obras', cpf: '123.456.789-00', shift: '07:00–17:30',
  saturdayUntilNoon: false, status: 'Ativo', hasLogin: true,
};

test('compact employee row retains employee information and accessible actions', () => {
  const row = render(employee, { enrolled: true });
  const cells = row.nodes.filter((node) => node.type === 'td');
  assert.equal(cells.length, 5);
  assert.equal(cells[0].props.children[0].props.children, 'Ana Silva');
  assert.equal(cells[1].props.children[1].props.children, employee.cpf);
  const summary = row.nodes.find((node) => node.type === 'summary');
  assert.equal(summary.props['aria-label'], 'Ações de Ana Silva');
  const buttons = row.nodes.filter((node) => node.type === 'button');
  for (const label of ['Atualizar rosto', 'Remover rosto', 'Editar', 'Senha', 'Arquivar', 'Excluir']) {
    assert.ok(buttons.some((node) => node.props.children === label), `${label} missing`);
  }
  buttons.find((node) => node.props.children === 'Editar').props.onClick();
  assert.equal(row.edited(), employee);
});

test('archived and unlinked employees retain their appropriate actions', () => {
  const archived = render({ ...employee, status: 'Arquivado' });
  const archivedButtons = archived.nodes.filter((node) => node.type === 'button').map((node) => node.props.children);
  assert.ok(archivedButtons.includes('Restaurar'));
  assert.ok(!archivedButtons.includes('Arquivar'));
  const unlinked = render({ ...employee, hasLogin: false });
  const buttons = unlinked.nodes.filter((node) => node.type === 'button');
  assert.ok(buttons.some((node) => node.props.children === 'Vincular'));
  assert.equal(buttons.find((node) => node.props.children === 'Cadastrar rosto').props.disabled, true);
});

test('compact employee-list styling does not apply to recent attendance', () => {
  const recent = source.slice(source.indexOf('<h3>Últimas marcações</h3>'), source.indexOf("{isManager && activeView === 'employees'"));
  const employees = source.slice(source.indexOf('<h3>Funcionários cadastrados</h3>'));
  assert.match(employees, /className="table-wrap employees-table-wrap employee-management-table"/);
  assert.match(recent, /className="table-wrap employees-table-wrap"/);
  assert.doesNotMatch(recent, /employee-management-table/);
});
