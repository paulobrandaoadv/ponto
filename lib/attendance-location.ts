export type LocationSnapshot = {
  latitude: number;
  longitude: number;
  accuracy: number;
};

export type LocationPurpose = 'attendance' | 'face';

export function getLocationErrorMessage(code: number, purpose: LocationPurpose = 'attendance') {
  const prefix = purpose === 'face' ? 'O rosto foi validado, mas ' : '';
  const nextStep = purpose === 'face'
    ? ' Abra Meu ponto para concluir a marcação manualmente.'
    : ' Verifique as permissões do navegador e tente novamente.';

  if (code === 1) {
    return `${prefix}a permissão de localização foi negada. Ative os Serviços de Localização do aparelho e permita o acesso para este site nas configurações do navegador.${nextStep}`;
  }
  if (code === 2) {
    return `${prefix}não foi possível determinar a localização. Ative o GPS/Serviços de Localização e tente em uma área aberta.${nextStep}`;
  }
  if (code === 3) {
    return `${prefix}a localização demorou demais. Confira o GPS e o sinal do aparelho e tente novamente.${nextStep}`;
  }
  return `${prefix}não foi possível obter a localização. Confira as configurações de localização do aparelho.${nextStep}`;
}

export function requestAttendanceLocation(purpose: LocationPurpose = 'attendance') {
  return new Promise<LocationSnapshot>((resolve, reject) => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      const message = purpose === 'face'
        ? 'O rosto foi validado, mas este navegador não oferece localização. Abra Meu ponto para concluir a marcação manualmente.'
        : 'Este navegador não oferece localização. Use um navegador compatível para registrar o ponto.';
      reject(new Error(message));
      return;
    }

    navigator.geolocation.getCurrentPosition(
      ({ coords }) => resolve({
        latitude: coords.latitude,
        longitude: coords.longitude,
        accuracy: coords.accuracy,
      }),
      (error) => reject(new Error(getLocationErrorMessage(error.code, purpose))),
      { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 },
    );
  });
}
