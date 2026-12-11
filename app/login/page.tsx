'use client';

import { FormEvent, useCallback, useRef, useState } from 'react';
import Image from 'next/image';
import { useRouter } from 'next/navigation';
import FaceCamera from '@/components/FaceCamera';
import NetworkStatusBanner from '@/components/NetworkStatusBanner';
import PasswordInput from '@/components/PasswordInput';
import { faceExitNeedsReturnConfirmation, facePunchOptions, facePunchVerificationWarning, hasOpenSessionAfterExit, isRetryableFaceAttendanceError, type FacePunchType } from '@/lib/face-attendance';
import { attendanceDate } from '@/lib/attendance-time';
import { FaceRecognitionError } from '@/lib/face-recognition';
import { requestAttendanceLocation } from '@/lib/attendance-location';
import { supabase } from '@/lib/supabase';

type LoginMode = 'face' | 'face-action' | 'manual' | 'processing' | 'punch-error';
type FaceAuthResult = {
  error?: string;
  matched?: boolean;
  employeeId?: string;
  employeeName?: string;
  overnightSchedule?: boolean;
  tokenHash?: string;
  challengeId?: string;
};

const facePunchLabels: Record<FacePunchType, string> = {
  entrada: 'Entrada',
  saida_almoco: 'Iniciar intervalo',
  retorno_almoco: 'Retorno do intervalo',
  saida: 'Encerrar jornada',
};

export default function LoginPage() {
  const router = useRouter();
  const [mode, setMode] = useState<LoginMode>('face');
  const [attempts, setAttempts] = useState(0);
  const [error, setError] = useState('');
  const [successMessage, setSuccessMessage] = useState('');
  const [loading, setLoading] = useState(false);
  const [faceVerifying, setFaceVerifying] = useState(false);
  const [pendingFacePunch, setPendingFacePunch] = useState<{
    employeeName: string;
    challengeId: string;
    openSessionId: string | null;
    startsNewDayShift: boolean;
    continuesOvernightShift: boolean;
  } | null>(null);
  const [lastFacePunchType, setLastFacePunchType] = useState<string | null>(null);
  const facePunchInFlight = useRef(false);

  const handleCameraError = useCallback((cameraError: Error) => {
    setMode('manual');
    setError(`${cameraError.message} Entre com seu nome ou matrícula e senha.`);
  }, []);

  const handleFaceFailure = useCallback((message: string) => {
    const nextAttempt = attempts + 1;
    setAttempts(nextAttempt);
    if (nextAttempt >= 3) {
      setMode('manual');
      setError(`${message} As três tentativas foram usadas; entre com seu nome ou matrícula e senha.`);
      return;
    }
    setError(`${message} Tentativa ${nextAttempt} de 3.`);
  }, [attempts]);

  const handleCaptureError = useCallback((captureError: unknown) => {
    if (captureError instanceof FaceRecognitionError && captureError.kind === 'model') {
      setMode('manual');
      setError('O reconhecimento facial está indisponível neste navegador. Entre com seu nome ou matrícula e senha.');
      return;
    }
    setMode('manual');
    setError(`${captureError instanceof Error ? captureError.message : 'Não foi possível processar a imagem facial.'} Use o login manual.`);
  }, []);

  const handleFaceCapture = async (descriptor: number[]) => {
    if (!supabase) {
      setMode('manual');
      setError('O Supabase ainda não está configurado. Verifique as variáveis do servidor.');
      return;
    }

    setError('');
    setSuccessMessage('');
    let response: Response;
    let result: FaceAuthResult;
    try {
      response = await fetch('/api/faces/authenticate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ descriptor }),
      });
      result = await response.json() as FaceAuthResult;
    } catch {
      setMode('manual');
      setError('Não foi possível conectar ao reconhecimento facial. Use o login manual ou tente novamente mais tarde.');
      return;
    }

    if (!response.ok) {
      setMode('manual');
      setError(result.error || 'Não foi possível verificar o rosto. Use o login manual.');
      return;
    }
    if (!result.matched) {
      handleFaceFailure('Rosto não reconhecido. Confira a iluminação e tente novamente.');
      return;
    }
    if (!result.employeeId || !result.employeeName || !result.tokenHash || !result.challengeId) {
      setMode('manual');
      setError('O servidor não concluiu a validação facial. Use o login manual.');
      return;
    }

    setMode('processing');
    let sessionEstablished = false;
    try {
      const { data, error: sessionError } = await supabase.auth.verifyOtp({
        token_hash: result.tokenHash,
        type: 'magiclink',
      });
      sessionEstablished = !sessionError && Boolean(data.session);
    } catch {
      setMode('manual');
      setError('O rosto foi validado, mas não foi possível iniciar a sessão. Use o login manual.');
      return;
    }
    if (!sessionEstablished) {
      setMode('manual');
      setError('O rosto foi validado, mas não foi possível iniciar a sessão. Use o login manual.');
      return;
    }

    try {
      const { data: lastPunch, error: lastPunchError } = await supabase
        .from('attendance_records')
        .select('event_type')
        .eq('employee_id', result.employeeId)
        .neq('status', 'rejected')
        .order('recorded_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (lastPunchError) {
        setMode('punch-error');
        setError(`Não foi possível consultar a última marcação: ${lastPunchError.message}. Abra Meu ponto para continuar.`);
        return;
      }
      const { data: openSession, error: sessionReadError } = await supabase
        .from('work_sessions')
        .select('id,started_at')
        .eq('employee_id', result.employeeId)
        .eq('status', 'open')
        .limit(1)
        .maybeSingle();
      if (sessionReadError) throw new Error(sessionReadError.message);
      const sessionStartedOnPreviousDay = Boolean(
        openSession &&
        attendanceDate(new Date(openSession.started_at)) < attendanceDate(new Date()),
      );
      const continuesOvernightShift = sessionStartedOnPreviousDay && Boolean(result.overnightSchedule);
      const startsNewDayShift = sessionStartedOnPreviousDay && !continuesOvernightShift;
      if (hasOpenSessionAfterExit(lastPunch?.event_type ?? null, Boolean(openSession)) && !startsNewDayShift) {
        setMode('punch-error');
        setError('Há uma divergência na jornada: existe uma saída registrada, mas a jornada ainda está aberta. Peça ao administrador para revisar as marcações.');
        return;
      }
      setPendingFacePunch({
        employeeName: result.employeeName,
        challengeId: result.challengeId,
        openSessionId: openSession?.id ?? null,
        startsNewDayShift,
        continuesOvernightShift,
      });
      setLastFacePunchType(lastPunch?.event_type ?? null);
    } catch (error) {
      setMode('punch-error');
      setError(`Não foi possível consultar a última marcação: ${error instanceof Error ? error.message : 'erro de conexão desconhecido'}. Abra Meu ponto para continuar.`);
      return;
    }
    setMode('face-action');
  };

  const handleFaceAttendance = async (eventType: FacePunchType) => {
    if (!supabase || !pendingFacePunch) {
      setMode('punch-error');
      setError('A verificação facial expirou. Abra Meu ponto e registre a marcação após entrar novamente.');
      return;
    }
    if (facePunchInFlight.current) return;
    const startsNewShift = eventType === 'entrada' && Boolean(pendingFacePunch.openSessionId) &&
      !pendingFacePunch.continuesOvernightShift;
    if (startsNewShift && !pendingFacePunch.startsNewDayShift && !window.confirm(
      'Iniciar uma nova jornada? A jornada anterior continuará incompleta e será enviada para revisão. Não serão criados horários de saída.',
    )) return;
    if (faceExitNeedsReturnConfirmation(lastFacePunchType, eventType) && !window.confirm(
      'Há uma saída para intervalo sem retorno registrado. Se você está voltando do intervalo, escolha "Retorno do intervalo". Se esta é realmente sua saída definitiva, ela será registrada, mas a jornada precisará de revisão. Continuar com a saída definitiva?',
    )) return;
    facePunchInFlight.current = true;

    setMode('processing');
    setError('');
    let locationSnapshot: { latitude: number; longitude: number; accuracy: number };
    try {
      locationSnapshot = await requestAttendanceLocation('face');
    } catch (locationError) {
      setMode('punch-error');
      setError(locationError instanceof Error ? locationError.message : 'Não foi possível obter o GPS.');
      facePunchInFlight.current = false;
      return;
    }

    let recordId: string | null = null;
    let attendanceError: { message: string; code?: string } | null = null;
    try {
      const commonParams = {
        p_location: null,
        p_notes: null,
        p_latitude: locationSnapshot.latitude,
        p_longitude: locationSnapshot.longitude,
        p_accuracy: locationSnapshot.accuracy,
        p_challenge_id: pendingFacePunch.challengeId,
        p_request_id: crypto.randomUUID(),
      };
      const attendanceResult = startsNewShift
        ? await supabase.rpc('record_new_shift_after_incomplete', {
          ...commonParams, p_previous_session_id: pendingFacePunch.openSessionId,
        })
        : await supabase.rpc('record_own_attendance_with_face', {
          ...commonParams, p_event_type: eventType,
        });
      recordId = attendanceResult.data;
      attendanceError = attendanceResult.error;
    } catch {
      setMode('punch-error');
      setError('Sua identidade foi validada e a sessão foi iniciada, mas não foi possível registrar o ponto. Abra Meu ponto para concluir manualmente.');
      facePunchInFlight.current = false;
      return;
    }
    if (attendanceError || !recordId) {
      if (isRetryableFaceAttendanceError(attendanceError)) {
        if (attendanceError.message.startsWith('A jornada anterior foi encerrada.')) {
          setLastFacePunchType('saida');
        }
        setMode('face-action');
        setError(`${attendanceError.message} Escolha outra marcação ou abra Meu ponto.`);
        facePunchInFlight.current = false;
        return;
      }
      setMode('punch-error');
      setError(
        `Sua identidade foi validada e a sessão foi iniciada, mas não foi possível registrar o ponto: ${attendanceError?.message || 'registro não retornado'}`,
      );
      facePunchInFlight.current = false;
      return;
    }

    let verificationWarning: string;
    try {
      const [savedResult, alertsResult] = await Promise.all([
        supabase.from('attendance_records').select('work_session_id, work_session_error').eq('id', recordId).single(),
        supabase.from('attendance_alerts').select('id').eq('attendance_record_id', recordId)
          .eq('alert_type', 'inconsistent_sequence').limit(1),
      ]);
      verificationWarning = facePunchVerificationWarning(
        Boolean(savedResult.error || alertsResult.error || !savedResult.data),
        savedResult.data?.work_session_id ?? null,
        savedResult.data?.work_session_error ?? null,
        Boolean(alertsResult.data?.length),
      );
    } catch {
      verificationWarning = facePunchVerificationWarning(true, null, null, false);
    }

    let signOutFailed = false;
    try {
      const { error: signOutError } = await supabase.auth.signOut({ scope: 'local' });
      if (signOutError) {
        signOutFailed = true;
        console.error('Attendance recorded, but local sign-out returned an error.', signOutError);
      }
    } catch (signOutError) {
      signOutFailed = true;
      console.error('Attendance recorded, but local sign-out failed.', signOutError);
    }

    setAttempts(0);
    setError(verificationWarning);
    setSuccessMessage(
      signOutFailed
        ? `${facePunchLabels[eventType]} registrada. ${pendingFacePunch.employeeName}. Não foi possível confirmar a saída da conta neste aparelho; avise o administrador.`
        : `${facePunchLabels[eventType]} registrada. ${pendingFacePunch.employeeName}${startsNewShift ? '. A jornada anterior ficou incompleta e será revisada.' : ''}`,
    );
    setPendingFacePunch(null);
    setMode('face');
    facePunchInFlight.current = false;
  };

  const handleManualSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError('');

    const formData = new FormData(event.currentTarget);
    const identity = String(formData.get('identity') || '').trim();
    const password = String(formData.get('password') || '');

    if (!identity || !password) {
      setError('Informe seu nome ou matrícula e senha para continuar.');
      return;
    }

    if (!supabase) {
      setError('As variáveis do Supabase ainda não foram configuradas. Verifique .env.local.');
      return;
    }

    setLoading(true);
    let response: Response;
    let result: {
      error?: string;
      session?: { access_token: string; refresh_token: string };
    };
    try {
      response = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identity, password }),
      });
      result = await response.json() as typeof result;
    } catch {
      setLoading(false);
      setError('Não foi possível conectar ao servidor de autenticação. Tente novamente.');
      return;
    }

    if (!response.ok || !result.session) {
      setLoading(false);
      setError(result.error || 'Não foi possível entrar no sistema.');
      return;
    }

    const { error: sessionError } = await supabase.auth.setSession(result.session);
    setLoading(false);

    if (sessionError) {
      setError('A autenticação foi aceita, mas não foi possível iniciar a sessão. Tente novamente.');
      return;
    }

    router.push('/dashboard');
  };

  const openManualLogin = () => {
    setMode('manual');
    setError('');
  };

  return (
    <main className="login-page">
      <section key={mode} className="login-panel">
        <NetworkStatusBanner />
        <div className="login-heading">
          <Image className="login-logo" src="/anbelo-logo.png" alt="Logo Anbelo" width={48} height={52} priority />
          <h1>
            {mode === 'face' ? 'Bater o Ponto pela Facial' : mode === 'face-action' ? 'Escolha a marcação' : mode === 'processing' ? pendingFacePunch ? 'Registrando ponto' : 'Validando identidade' : mode === 'punch-error' ? 'Marcação não concluída' : 'Acessar sistema'}
          </h1>
          <p className="login-description">
            {mode === 'face'
              ? 'Centralize seu rosto: a identificação será feita automaticamente. Você terá até três tentativas de reconhecimento.'
              : mode === 'face-action'
                ? `Identidade validada para ${pendingFacePunch?.employeeName || 'funcionário'}. Escolha exatamente o que deseja registrar.`
              : mode === 'processing'
                ? pendingFacePunch
                  ? 'Estamos solicitando sua localização e registrando a marcação escolhida.'
                  : 'Estamos confirmando sua identidade e preparando as opções de marcação.'
                : mode === 'punch-error'
                  ? 'Sua identidade foi validada, mas a marcação precisa ser concluída no sistema.'
                  : 'Entre com seu e-mail, nome, matrícula ou código de registro e senha.'}
          </p>
        </div>

        {mode === 'face' ? (
          <div>
            {successMessage ? (
              <p
                role="status"
                aria-live="polite"
                className="login-success"
              >
                {successMessage}
              </p>
            ) : null}
            {!successMessage ? <>
              <FaceCamera
                buttonText="Validar identidade"
                automatic
                onCameraError={handleCameraError}
                onCapture={async (descriptor) => {
                  setFaceVerifying(true);
                  try {
                    await handleFaceCapture(descriptor);
                  } finally {
                    setFaceVerifying(false);
                  }
                }}
                onCaptureError={handleCaptureError}
              />
              <p className="subtle" style={{ marginTop: 12, textAlign: 'center' }}>
                Tentativas: {attempts} de 3
              </p>
            </> : (
              <button type="button" className="btn primary" onClick={() => { setSuccessMessage(''); setError(''); }} style={{ width: '100%' }}>
                Iniciar próxima leitura
              </button>
            )}
            <button type="button" className="btn secondary" disabled={faceVerifying} onClick={openManualLogin} style={{ width: '100%', marginTop: 4 }}>
              Entrar com nome ou matrícula e senha
            </button>
          </div>
        ) : null}

        {mode === 'face-action' ? (
          <div style={{ display: 'grid', gap: 10 }}>
            <p className="subtle">
              A saída após a meia-noite continua pertencendo à jornada iniciada no dia anterior. Jornadas noturnas podem continuar após a virada do dia; uma nova entrada em outra data inicia outra jornada e envia a anterior para revisão.
              Marcações fora da sequência serão sinalizadas para revisão.
            </p>
            {lastFacePunchType === 'saida_almoco' ? (
              <p className="subtle">A última marcação foi saída para intervalo. Ao voltar, escolha retorno do intervalo.</p>
            ) : null}
            {facePunchOptions(lastFacePunchType).map((eventType) => (
              <button
                key={eventType}
                type="button"
                className={eventType === 'entrada' ? 'btn secondary' : 'btn primary'}
                disabled={loading}
                onClick={() => handleFaceAttendance(eventType)}
              >
                {facePunchLabels[eventType]}
              </button>
            ))}
            <button type="button" className="btn secondary" onClick={() => router.replace('/dashboard')}>
              Abrir Meu ponto sem marcar agora
            </button>
          </div>
        ) : null}

        {mode === 'manual' ? (
          <form onSubmit={handleManualSubmit}>
            <div style={{ display: 'grid', gap: 14 }}>
              <div>
                <label htmlFor="identity">E-mail, nome, matrícula ou código de registro</label>
                <input id="identity" name="identity" type="text" autoComplete="username" placeholder="Seu e-mail, nome ou código" required />
              </div>
              <div>
                <label htmlFor="password">Senha</label>
                <PasswordInput id="password" name="password" autoComplete="current-password" placeholder="Sua senha" required />
              </div>
              <button type="submit" disabled={loading} className="btn primary">
                {loading ? 'Entrando...' : 'Entrar'}
              </button>
              <button type="button" className="btn secondary" onClick={() => {
                setAttempts(0);
                setMode('face');
                setError('');
                setSuccessMessage('');
              }}>
                Voltar à leitura facial
              </button>
            </div>
          </form>
        ) : null}

        {mode === 'processing' ? (
          <div role="status" aria-live="polite" className="login-processing">Aguarde enquanto o ponto é registrado...</div>
        ) : null}

        {mode === 'punch-error' ? (
          <button type="button" className="btn primary" onClick={() => router.replace('/dashboard')}>
            Abrir Meu ponto
          </button>
        ) : null}

        {error ? (
          <div role="alert" style={{ marginTop: 14, padding: '0.75rem 0.9rem', borderRadius: 12, background: 'rgba(217, 90, 90, 0.08)', color: '#a63232', fontSize: '0.9rem' }}>
            {error}
          </div>
        ) : null}
      </section>
      <style jsx>{`
        .login-panel {
          animation: enter 220ms ease-out;
        }
        @keyframes enter {
          from { opacity: 0; transform: translateY(8px); }
          to { opacity: 1; transform: translateY(0); }
        }
      `}</style>
    </main>
  );
}
