type CameraErrorDetails = { name?: unknown; message?: unknown };

function hasCameraErrorDetails(error: unknown): error is CameraErrorDetails {
  return typeof error === 'object' && error !== null;
}

export function getCameraErrorMessage(error: unknown) {
  const details = hasCameraErrorDetails(error) ? error : null;
  const name = typeof details?.name === 'string' ? details.name : '';

  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'O navegador bloqueou o acesso à câmera. Permita a câmera para este site nas configurações do navegador e tente novamente.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'Não foi encontrada uma câmera neste aparelho. Conecte ou habilite uma câmera.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'A câmera não pôde iniciar. Feche outros aplicativos que possam estar usando a câmera e tente novamente.';
  }
  if (name === 'SecurityError') {
    return 'O acesso à câmera exige uma conexão segura (HTTPS). Abra o sistema pelo endereço seguro.';
  }
  if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') {
    return 'A câmera deste aparelho não é compatível com a configuração solicitada. Tente outro aparelho.';
  }
  return typeof details?.message === 'string' && details.message
    ? details.message
    : 'Não foi possível iniciar a câmera. Confira as permissões do navegador ou use o login manual.';
}
