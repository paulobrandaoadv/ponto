import { calculatePaymentCents, parseHourlyRateCents } from '@/lib/report-payment';
import { receiptMoney } from '@/lib/employee-receipts';

type EmployeeHourlyEstimateProps = {
  totalMinutes: number;
  hourlyRate: string;
  onHourlyRateChange: (value: string) => void;
};

export default function EmployeeHourlyEstimate({
  totalMinutes,
  hourlyRate,
  onHourlyRateChange,
}: EmployeeHourlyEstimateProps) {
  const rateCents = parseHourlyRateCents(hourlyRate);
  let amountCents: number | null = null;
  let calculationError = '';

  if (rateCents !== null) {
    try {
      amountCents = calculatePaymentCents(totalMinutes, rateCents);
    } catch (error) {
      calculationError = error instanceof Error ? error.message : 'Não foi possível calcular a estimativa.';
    }
  }

  return (
    <section className="employee-hours-filter" aria-labelledby="hourly-estimate-title">
      <h4 id="hourly-estimate-title">Estimativa do valor das horas</h4>
      <div className="field">
        <label htmlFor="employee-hourly-rate">Valor da hora (R$)</label>
        <input
          id="employee-hourly-rate"
          type="text"
          inputMode="decimal"
          autoComplete="off"
          placeholder="Ex.: 15,00"
          value={hourlyRate}
          onChange={(event) => onHourlyRateChange(event.target.value)}
        />
      </div>
      {hourlyRate.trim() && rateCents === null ? (
        <p className="employee-overtime-error" role="alert">Informe um valor-hora válido e maior que zero, por exemplo 15,00.</p>
      ) : null}
      {calculationError ? <p className="employee-overtime-error" role="alert">{calculationError}</p> : null}
      {amountCents !== null ? (
        <p role="status"><strong>Valor estimado: {receiptMoney(amountCents)}</strong></p>
      ) : null}
      <p className="subtle">
        Cálculo das horas exibidas, incluindo marcações pendentes. Não desconta vales ou pagamentos nem calcula adicionais e encargos.
        É apenas uma estimativa, não uma confirmação de pagamento. O valor da hora não é salvo.
      </p>
    </section>
  );
}
