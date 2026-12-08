export type FacePunchType = 'entrada' | 'saida_almoco' | 'retorno_almoco' | 'saida';

export function hasOpenSessionAfterExit(lastEvent: string | null, hasOpenSession: boolean): boolean {
  return lastEvent === 'saida' && hasOpenSession;
}

export function facePunchOptions(lastEvent: string | null): FacePunchType[] {
  if (lastEvent === 'saida') return ['entrada'];
  return ['entrada', 'saida_almoco', 'retorno_almoco', 'saida'];
}

export function faceExitNeedsReturnConfirmation(lastEvent: string | null, eventType: FacePunchType): boolean {
  return lastEvent === 'saida_almoco' && eventType === 'saida';
}

export function facePunchVerificationWarning(
  verificationFailed: boolean,
  workSessionId: string | null,
  workSessionError: string | null,
  hasInconsistentAlert: boolean,
): string {
  if (verificationFailed) {
    return 'A marcação foi registrada, mas não foi possível verificar a jornada. Não registre novamente; peça ao administrador para conferir.';
  }
  if (!workSessionId || workSessionError || hasInconsistentAlert) {
    return 'A marcação foi registrada, mas a jornada precisa de revisão e as horas podem não ser calculadas. Não registre novamente; peça ao administrador para conferir as marcações.';
  }
  return '';
}

export function isRetryableFaceAttendanceError(
  error: { code?: string; message: string } | null,
): error is { code: string; message: string } {
  return error?.code === 'P0001' && (
    error.message.startsWith('Já existe uma jornada aberta. Não é possível registrar outra entrada.')
    || error.message.startsWith('A última marcação já é deste tipo. Não é possível registrá-la novamente em sequência.')
    || error.message.startsWith('A jornada anterior foi encerrada. A próxima marcação deve ser uma entrada.')
  );
}
