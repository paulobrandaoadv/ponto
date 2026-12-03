const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const ts = require('typescript');

function load(file, dependencies = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const context = {
    exports: {}, Error, Intl,
    require: (name) => {
      if (name in dependencies) return dependencies[name];
      throw new Error(`Unexpected dependency: ${name}`);
    },
  };
  vm.runInNewContext(compiled, context);
  return context.exports;
}

const payment = load('lib/report-payment.ts');
const time = load('lib/attendance-time.ts');
const worked = load('lib/attendance-worked.ts', { './attendance-time': time });
const receipts = load('lib/employee-receipts.ts', {
  '@/lib/supabase': {},
});
const EmployeeHourlyEstimate = load('components/EmployeeHourlyEstimate.tsx', {
  'react/jsx-runtime': require('react/jsx-runtime'),
  '@/lib/report-payment': payment,
  '@/lib/employee-receipts': receipts,
}).default;

function render(totalMinutes, hourlyRate) {
  return renderToStaticMarkup(React.createElement(EmployeeHourlyEstimate, {
    totalMinutes, hourlyRate, onHourlyRateChange() {},
  }));
}

test('estimates the currently displayed hours using the entered hourly rate', () => {
  assert.match(render(105, '15,00'), /Valor estimado: R\$\s*26,25/);
  assert.match(render(30, '15,00'), /Valor estimado: R\$\s*7,50/);
  assert.match(render(0, '15,00'), /Valor estimado: R\$\s*0,00/);
});

test('does not present a value for an empty or invalid hourly rate', () => {
  assert.doesNotMatch(render(60, ''), /Valor estimado:/);
  const invalid = render(60, '0');
  assert.match(invalid, /Informe um valor-hora válido/);
  assert.doesNotMatch(invalid, /Valor estimado:/);
});

test('uses only the worked minutes in the selected period, including pending shifts', () => {
  const punches = [
    { type: 'entrada', recordedAt: '2026-11-10T11:00:00Z', status: 'confirmed' },
    { type: 'saida', recordedAt: '2026-11-10T13:00:00Z', status: 'pending' },
    { type: 'entrada', recordedAt: '2026-11-11T11:00:00Z', status: 'confirmed' },
    { type: 'saida', recordedAt: '2026-11-11T12:00:00Z', status: 'confirmed' },
  ];
  const allHours = worked.calculateWorkedHours(punches);
  const selected = worked.filterWorkedDays(allHours.days, '2026-11-10', '2026-11-10');
  assert.match(render(allHours.totalMinutes, '15,00'), /Valor estimado: R\$\s*45,00/);
  assert.match(render(selected.totalMinutes, '15,00'), /Valor estimado: R\$\s*30,00/);
});

test('reports calculation overflow instead of presenting a misleading value', () => {
  const result = render(Number.MAX_SAFE_INTEGER, '15,00');
  assert.match(result, /excede o limite permitido/);
  assert.doesNotMatch(result, /Valor estimado:/);
});
