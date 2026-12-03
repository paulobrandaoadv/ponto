'use client';

import { useEffect, useState } from 'react';

export default function NetworkStatusBanner() {
  const [offline, setOffline] = useState(false);

  useEffect(() => {
    const updateStatus = () => setOffline(!navigator.onLine);
    updateStatus();
    window.addEventListener('online', updateStatus);
    window.addEventListener('offline', updateStatus);
    return () => {
      window.removeEventListener('online', updateStatus);
      window.removeEventListener('offline', updateStatus);
    };
  }, []);

  if (!offline) return null;

  return (
    <div className="network-status" role="status">
      Sem conexão com a internet. Conecte-se novamente para entrar ou registrar o ponto. Se a conexão caiu durante um envio, confira o histórico antes de repetir a marcação.
    </div>
  );
}
