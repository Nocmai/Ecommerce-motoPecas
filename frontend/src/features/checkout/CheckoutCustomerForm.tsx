import React, { useEffect, useRef, useState } from 'react';
import { ApiClientError } from '../../services/apiClient';

export type UiState = 'loading' | 'empty' | 'error' | 'success';

const CHECKOUT_FIELD_LABELS: Record<string, string> = {
  full_name: 'Nome completo',
  cpf: 'CPF',
  email: 'E-mail',
  phone: 'Telefone',
  address: 'Endereço',
  street: 'Logradouro',
  number: 'Número',
  neighborhood: 'Bairro',
  city: 'Cidade',
  state: 'UF',
  zip_code: 'CEP',
  lgpd_consent: 'Consentimento LGPD',
  items: 'Carrinho',
  fulfillment_mode: 'Modalidade de entrega',
};

interface ViaCepResponse {
  logradouro?: string;
  bairro?: string;
  localidade?: string;
  uf?: string;
  erro?: boolean;
}

function formatZipCode(value: string): string {
  const digits = value.replace(/\D/g, '').slice(0, 8);
  return digits.length > 5 ? `${digits.slice(0, 5)}-${digits.slice(5)}` : digits;
}

export interface CheckoutRegistrationResponse {
  requestId: string;
  consentId: string;
  consentTimestamp: string;
  consentVersion: string;
  nextStep: 'STOCK_RESERVATION';
  orderId: string;
}

export interface CheckoutCustomerFormProps {
  consentVersion: string;
  hasCartItems: boolean;
  onSubmitRegistration: (payload: {
    fullName: string;
    cpf: string;
    email: string;
    phone: string;
    address: {
      street: string;
      number: string;
      complement: string;
      neighborhood: string;
      city: string;
      state: string;
      zipCode: string;
    };
    lgpdConsent: boolean;
    consentVersion: string;
    fulfillmentMode: 'FRETE_NACIONAL' | 'MOTOBOY' | 'BALCAO';
  }) => Promise<CheckoutRegistrationResponse>;
}

/**
 * Formulário de identificação, endereço e consentimento imutável LGPD (US05a),
 * estilizado com o Design System Cerrado MotoPeças (High-Contrast Automotive Daylight).
 */
export const CheckoutCustomerForm: React.FC<CheckoutCustomerFormProps> = ({
  consentVersion,
  hasCartItems,
  onSubmitRegistration,
}) => {
  const [fullName, setFullName] = useState('');
  const [cpf, setCpf] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [street, setStreet] = useState('');
  const [number, setNumber] = useState('');
  const [complement, setComplement] = useState('');
  const [neighborhood, setNeighborhood] = useState('');
  const [city, setCity] = useState('');
  const [stateUf, setStateUf] = useState('GO');
  const [zipCode, setZipCode] = useState('');
  const [lgpdConsent, setLgpdConsent] = useState(false);
  const [fulfillmentMode, setFulfillmentMode] = useState<'FRETE_NACIONAL' | 'MOTOBOY' | 'BALCAO'>('BALCAO');

  const [uiState, setUiState] = useState<UiState>(hasCartItems ? 'empty' : 'empty');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [result, setResult] = useState<CheckoutRegistrationResponse | null>(null);
  const [zipLookupState, setZipLookupState] = useState<'idle' | 'loading' | 'success' | 'error'>('idle');
  const [zipLookupMessage, setZipLookupMessage] = useState<string | null>(null);
  const isSubmittingRef = useRef(false);
  const zipDigits = zipCode.replace(/\D/g, '');

  useEffect(() => {
    if (zipDigits.length !== 8) {
      setZipLookupState('idle');
      setZipLookupMessage(null);
      return;
    }

    const controller = new AbortController();
    setZipLookupState('loading');
    setZipLookupMessage(null);

    async function lookupZipCode() {
      try {
        const response = await fetch(`https://viacep.com.br/ws/${zipDigits}/json/`, {
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error('Serviço de consulta de CEP indisponível.');
        }

        const address = (await response.json()) as ViaCepResponse;
        if (address.erro || !address.localidade || !address.uf) {
          throw new Error('CEP não encontrado. Confira o número ou preencha o endereço manualmente.');
        }

        setStreet(address.logradouro ?? '');
        setNeighborhood(address.bairro ?? '');
        setCity(address.localidade);
        setStateUf(address.uf.toUpperCase());
        setZipLookupState('success');
        setZipLookupMessage('Endereço localizado. Confira os dados e informe o número.');
      } catch (error) {
        if (controller.signal.aborted) return;
        setZipLookupState('error');
        setZipLookupMessage(
          error instanceof Error
            ? `${error.message} Você pode preencher o endereço manualmente.`
            : 'Não foi possível consultar o CEP. Preencha o endereço manualmente.'
        );
      }
    }

    void lookupZipCode();
    return () => controller.abort();
  }, [zipDigits]);

  if (!hasCartItems && uiState === 'empty') {
    return (
      <section data-state="empty" aria-live="polite" className="flex flex-col gap-md">
        <h2 className="font-headline text-headline-md text-on-surface">Dados do Checkout</h2>
        <p className="font-body text-body-md text-on-surface-variant">
          Seu carrinho está vazio. Adicione itens antes de informar os dados cadastrais.
        </p>
      </section>
    );
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (isSubmittingRef.current || uiState === 'success') return;
    isSubmittingRef.current = true;
    setUiState('loading');
    setErrorMessage(null);
    setFieldErrors({});

    try {
      const response = await onSubmitRegistration({
        fullName,
        cpf,
        email,
        phone,
        address: {
          street,
          number,
          complement,
          neighborhood,
          city,
          state: stateUf,
          zipCode,
        },
        lgpdConsent,
        consentVersion,
        fulfillmentMode,
      });
      setResult(response);
      setUiState('success');
    } catch (err: unknown) {
      if (err instanceof ApiClientError && Array.isArray(err.payload.errors)) {
        const mapped: Record<string, string> = {};
        for (const issue of err.payload.errors) {
          if (
            typeof issue === 'object' &&
            issue !== null &&
            'field' in issue &&
            typeof issue.field === 'string' &&
            'message' in issue &&
            typeof issue.message === 'string'
          ) {
            mapped[issue.field] = issue.message;
          }
        }
        setFieldErrors(mapped);
        setErrorMessage(
          Object.keys(mapped).length > 0
            ? 'Não foi possível concluir o cadastro. Confira os campos indicados:'
            : err.message
        );
      } else if (err instanceof ApiClientError) {
        setErrorMessage(err.message);
      } else if (err instanceof TypeError) {
        setErrorMessage('Não foi possível conectar ao servidor. Verifique se a API está em execução e tente novamente.');
      } else {
        setErrorMessage(
          err instanceof Error
            ? err.message
            : 'Não foi possível validar os dados cadastrais do checkout.'
        );
      }

      setUiState('error');
    } finally {
      isSubmittingRef.current = false;
    }
  }

  const inputClass =
    'min-h-[44px] w-full px-md rounded border border-outline-variant bg-surface text-on-surface font-body text-body-md focus:border-primary focus:ring-1 focus:ring-primary';
  const monoInputClass =
    'min-h-[44px] w-full px-md rounded border border-outline-variant bg-surface text-on-surface font-mono text-mono-md tabular-nums focus:border-primary focus:ring-1 focus:ring-primary';

  return (
    <section data-state={uiState} aria-live="polite" className="flex flex-col gap-lg">
      <div className="flex flex-wrap items-center justify-between gap-md pb-md border-b border-outline-variant">
        <h2 className="font-headline text-headline-md text-on-surface">
          1. Identificação, Endereço &amp; LGPD
        </h2>
        <span className="inline-flex items-center px-sm py-xs rounded bg-primary-container text-on-primary-container font-mono text-mono-sm">
          {consentVersion}
        </span>
      </div>

      {uiState === 'loading' && (
        <div
          role="status"
          className="flex items-center gap-sm p-md rounded bg-surface-container-low border border-outline-variant text-on-surface-variant font-body text-body-md"
        >
          <span className="material-symbols-outlined text-[20px] text-primary shrink-0" aria-hidden="true">
            sync
          </span>
          <span>Validando dados cadastrais e registrando aceite LGPD...</span>
        </div>
      )}

      {uiState === 'error' && errorMessage && (
        <div
          role="alert"
          className="p-lg rounded-md bg-warning-container border border-warning text-on-warning-container flex flex-col gap-xs"
        >
          <p className="font-title text-title-md">{errorMessage}</p>
          {Object.entries(fieldErrors).map(([field, message]) => (
            <p key={field} data-error-field={field} className="font-body text-body-md">
              <strong>{CHECKOUT_FIELD_LABELS[field] ?? field}:</strong> {message}
            </p>
          ))}
        </div>
      )}

      {uiState === 'success' && result && (
        <div
          data-testid="checkout-consent-success"
          className="p-lg rounded-md bg-success-container border border-success text-on-success-container flex flex-col gap-xs"
        >
          <p className="font-title text-title-md">
            Consentimento registrado ({result.consentVersion}) em {result.consentTimestamp}.
          </p>
          <p className="font-body text-body-md">Avançando para reserva de estoque...</p>
        </div>
      )}

      <form onSubmit={handleSubmit} noValidate className="flex flex-col gap-lg">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-md">
          <label className="sm:col-span-2 flex flex-col gap-xs">
            <span className="font-label text-label-lg text-on-surface">Nome completo</span>
            <input
              name="fullName"
              placeholder="Nome completo"
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              required
              className={inputClass}
            />
          </label>

          <label className="flex flex-col gap-xs">
            <span className="font-label text-label-lg text-on-surface">Modalidade de entrega</span>
            <select
              value={fulfillmentMode}
              onChange={(event) =>
                setFulfillmentMode(event.target.value as 'FRETE_NACIONAL' | 'MOTOBOY' | 'BALCAO')
              }
              className={inputClass}
            >
              <option value="BALCAO">Retirada no balcão</option>
              <option value="MOTOBOY">Motoboy local</option>
              <option value="FRETE_NACIONAL">Frete nacional</option>
            </select>
          </label>

          <label className="flex flex-col gap-xs">
            <span className="font-label text-label-lg text-on-surface">CPF</span>
            <input
              name="cpf"
              placeholder="000.000.000-00"
              value={cpf}
              onChange={(e) => setCpf(e.target.value)}
              required
              className={monoInputClass}
            />
          </label>

          <label className="flex flex-col gap-xs">
            <span className="font-label text-label-lg text-on-surface">Telefone / WhatsApp</span>
            <input
              name="phone"
              placeholder="(62) 99999-9999"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              required
              className={monoInputClass}
            />
          </label>

          <label className="sm:col-span-2 flex flex-col gap-xs">
            <span className="font-label text-label-lg text-on-surface">E-mail</span>
            <input
              type="email"
              name="email"
              placeholder="voce@exemplo.com.br"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              className={inputClass}
            />
          </label>

          <label className="flex flex-col gap-xs">
            <span className="font-label text-label-lg text-on-surface">CEP</span>
            <input
              name="zipCode"
              placeholder="75250-000"
              value={zipCode}
              onChange={(e) => setZipCode(formatZipCode(e.target.value))}
              inputMode="numeric"
              autoComplete="postal-code"
              required
              className={monoInputClass}
            />
          </label>
          {zipLookupState !== 'idle' && (
            <p
              role={zipLookupState === 'error' ? 'alert' : 'status'}
              className={`sm:col-span-2 text-body-sm ${
                zipLookupState === 'error' ? 'text-error' : 'text-on-surface-variant'
              }`}
            >
              {zipLookupState === 'loading' ? 'Consultando CEP...' : zipLookupMessage}
            </p>
          )}

          <label className="flex flex-col gap-xs">
            <span className="font-label text-label-lg text-on-surface">Bairro</span>
            <input
              name="neighborhood"
              placeholder="Bairro"
              value={neighborhood}
              onChange={(e) => setNeighborhood(e.target.value)}
              required
              className={inputClass}
            />
          </label>

          <label className="sm:col-span-2 flex flex-col gap-xs">
            <span className="font-label text-label-lg text-on-surface">Logradouro</span>
            <input
              name="street"
              placeholder="Rua / Avenida"
              value={street}
              onChange={(e) => setStreet(e.target.value)}
              required
              className={inputClass}
            />
          </label>

          <label className="flex flex-col gap-xs">
            <span className="font-label text-label-lg text-on-surface">Número</span>
            <input
              name="number"
              placeholder="Número"
              value={number}
              onChange={(e) => setNumber(e.target.value)}
              required
              className={monoInputClass}
            />
          </label>

          <label className="flex flex-col gap-xs">
            <span className="font-label text-label-lg text-on-surface">Complemento</span>
            <input
              name="complement"
              placeholder="Opcional"
              value={complement}
              onChange={(e) => setComplement(e.target.value)}
              className={inputClass}
            />
          </label>

          <label className="flex flex-col gap-xs">
            <span className="font-label text-label-lg text-on-surface">Cidade</span>
            <input
              name="city"
              placeholder="Senador Canedo"
              value={city}
              onChange={(e) => setCity(e.target.value)}
              required
              className={inputClass}
            />
          </label>

          <label className="flex flex-col gap-xs">
            <span className="font-label text-label-lg text-on-surface">UF</span>
            <input
              name="state"
              maxLength={2}
              value={stateUf}
              onChange={(e) => setStateUf(e.target.value.toUpperCase())}
              required
              className={`${monoInputClass} text-center uppercase`}
            />
          </label>
        </div>

        <label className="flex items-start gap-md min-h-[44px] p-md rounded bg-surface-container-low border border-outline-variant cursor-pointer">
          <input
            type="checkbox"
            name="lgpdConsent"
            checked={lgpdConsent}
            onChange={(e) => setLgpdConsent(e.target.checked)}
            className="mt-xs w-5 h-5 rounded border-outline-variant text-primary focus:ring-secondary shrink-0"
          />
          <span className="font-body text-body-md text-on-surface-variant">
            Aceito o tratamento dos meus dados conforme a LGPD (versão{' '}
            <span className="font-mono text-mono-sm text-on-surface">{consentVersion}</span>). Este
            aceite é registrado de forma imutável no pedido.
          </span>
        </label>

        <button
          type="submit"
          disabled={uiState === 'loading' || uiState === 'success'}
          className="min-h-[48px] w-full rounded bg-primary px-xl text-on-primary font-label text-label-lg hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {uiState === 'loading' ? 'Validando dados...' : 'Continuar para reserva de estoque'}
        </button>
      </form>
    </section>
  );
};
