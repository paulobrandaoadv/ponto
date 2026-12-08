const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'face-attendance.ts'), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const context = { exports: {} };
vm.runInNewContext(compiled, context);
const { faceExitNeedsReturnConfirmation, facePunchOptions, facePunchVerificationWarning, hasOpenSessionAfterExit, isRetryableFaceAttendanceError } = context.exports;

test('detects an open database session after the latest exit', () => {
  assert.equal(hasOpenSessionAfterExit('saida', true), true);
  assert.equal(hasOpenSessionAfterExit('saida', false), false);
  assert.equal(hasOpenSessionAfterExit('entrada', true), false);
  assert.equal(hasOpenSessionAfterExit(null, true), false);
});

test('only entry is offered after a completed shift, not when a shift crosses midnight', () => {
  assert.deepEqual(Array.from(facePunchOptions('saida')), ['entrada']);
  assert.deepEqual(Array.from(facePunchOptions('retorno_almoco')), ['entrada', 'saida_almoco', 'retorno_almoco', 'saida']);
  assert.deepEqual(Array.from(facePunchOptions(null)), ['entrada', 'saida_almoco', 'retorno_almoco', 'saida']);
});

test('asks for confirmation before an exit when the interval has no return', () => {
  assert.equal(faceExitNeedsReturnConfirmation('saida_almoco', 'saida'), true);
  assert.equal(faceExitNeedsReturnConfirmation('saida_almoco', 'retorno_almoco'), false);
  assert.equal(faceExitNeedsReturnConfirmation('retorno_almoco', 'saida'), false);
});

test('warns when a saved facial punch cannot be verified or linked to a shift', () => {
  assert.match(facePunchVerificationWarning(true, null, null, false), /não foi possível verificar/);
  assert.match(facePunchVerificationWarning(false, null, null, false), /precisa de revisão/);
  assert.match(facePunchVerificationWarning(false, 'session', 'erro', false), /precisa de revisão/);
  assert.match(facePunchVerificationWarning(false, 'session', null, true), /precisa de revisão/);
  assert.equal(facePunchVerificationWarning(false, 'session', null, false), '');
});

test('only recognized server-side punch rejections allow choosing another facial punch', () => {
  assert.equal(isRetryableFaceAttendanceError({
    code: 'P0001',
    message: 'Já existe uma jornada aberta. Não é possível registrar outra entrada. Se necessário, solicite a revisão ao administrador.',
  }), true);
  assert.equal(isRetryableFaceAttendanceError({
    code: 'P0001',
    message: 'A última marcação já é deste tipo. Não é possível registrá-la novamente em sequência. Se necessário, solicite a revisão ao administrador.',
  }), true);
  assert.equal(isRetryableFaceAttendanceError({
    code: 'P0001',
    message: 'A jornada anterior foi encerrada. A próxima marcação deve ser uma entrada.',
  }), true);
  assert.equal(isRetryableFaceAttendanceError({ code: 'P0001', message: 'A verificação facial expirou.' }), false);
  assert.equal(isRetryableFaceAttendanceError({ code: 'NETWORK_ERROR', message: 'Já existe uma jornada aberta. Não é possível registrar outra entrada.' }), false);
  assert.equal(isRetryableFaceAttendanceError(null), false);
});
