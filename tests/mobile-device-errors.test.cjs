const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

function loadModule(name) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', name), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const context = { exports: {} };
  vm.runInNewContext(compiled, context);
  return context.exports;
}

const { getLocationErrorMessage } = loadModule('attendance-location.ts');
const { getCameraErrorMessage } = loadModule('face-camera-error.ts');

test('location errors give device-permission guidance and retain a manual fallback for facial attendance', () => {
  const permissionError = getLocationErrorMessage(1, 'face');
  assert.match(permissionError, /Serviços de Localização/);
  assert.match(permissionError, /Abra Meu ponto/);
  assert.match(getLocationErrorMessage(3), /demorou demais/);
  assert.match(getLocationErrorMessage(2), /área aberta/);
});

test('camera errors explain permission, missing-device, and in-use failures', () => {
  assert.match(getCameraErrorMessage(Object.assign(new Error(), { name: 'NotAllowedError' })), /Permita a câmera/);
  assert.match(getCameraErrorMessage(Object.assign(new Error(), { name: 'NotFoundError' })), /Não foi encontrada uma câmera/);
  assert.match(getCameraErrorMessage(Object.assign(new Error(), { name: 'NotReadableError' })), /Feche outros aplicativos/);
});
