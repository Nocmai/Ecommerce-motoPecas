/** Máscaras e formulário de checkout com validação visual de CPF e consentimento LGPD. */
import React, { useMemo, useState } from "react";

export function formatCpfMask(value: string): string {
  const digits = value.replace(/\D/g, "").slice(0, 11);
  return digits
    .replace(/(\d{3})(\d)/, "$1.$2")
    .replace(/(\d{3})(\d)/, "$1.$2")
    .replace(/(\d{3})(\d{1,2})$/, "$1-$2");
}

export function formatPhoneMask(value: string): string {
  const digits = value.replace(/\D/g, "").slice(0, 11);
  if (digits.length <= 10) {
    return digits.replace(/(\d{2})(\d)/, "($1) $2").replace(/(\d{4})(\d)/, "$1-$2");
  }
  return digits.replace(/(\d{2})(\d)/, "($1) $2").replace(/(\d{5})(\d)/, "$1-$2");
}

export function formatCepMask(value: string): string {
  const digits = value.replace(/\D/g, "").slice(0, 8);
  return digits.replace(/(\d{5})(\d)/, "$1-$2");
}

export function isCpfClientValid(rawCpf: string): boolean {
  const cpf = rawCpf.replace(/\D/g, "");
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;

  let sum = 0;
  for (let i = 0; i < 9; i += 1) sum += Number(cpf[i]) * (10 - i);
  let dv1 = (sum * 10) % 11;
  if (dv1 === 10) dv1 = 0;
  if (dv1 !== Number(cpf[9])) return false;

  sum = 0;
  for (let i = 0; i < 10; i += 1) sum += Number(cpf[i]) * (11 - i);
  let dv2 = (sum * 10) % 11;
  if (dv2 === 10) dv2 = 0;
  return dv2 === Number(cpf[10]);
}

interface CheckoutFormProps {
  consentVersion: string;
  items: Array<{ sku_variant_id: string; quantity: number }>;
  onSubmitOrder: (
    payload: Record<string, unknown>,
  ) => Promise<{ order_id: string; consent_timestamp: string }>;
}

type CheckoutStatus = "idle" | "loading" | "error" | "success";

export const CheckoutOrderForm: React.FC<CheckoutFormProps> = ({
  consentVersion,
  items,
  onSubmitOrder,
}) => {
  const [status, setStatus] = useState<CheckoutStatus>("idle");
  const [fullName, setFullName] = useState("");
  const [cpf, setCpf] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [zipCode, setZipCode] = useState("");
  const [street, setStreet] = useState("");
  const [number, setNumber] = useState("");
  const [neighborhood, setNeighborhood] = useState("");
  const [city, setCity] = useState("");
  const [stateUf, setStateUf] = useState("GO");
  const [lgpdConsent, setLgpdConsent] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [orderInfo, setOrderInfo] = useState<{
    order_id: string;
    consent_timestamp: string;
  } | null>(null);

  const cpfValid = useMemo(() => isCpfClientValid(cpf), [cpf]);

  if (items.length === 0) {
    return (
      <section data-ui-state="empty">
        <p>Nenhum item no carrinho para concluir o checkout.</p>
      </section>
    );
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const nextErrors: Record<string, string> = {};

    if (!cpfValid) {
      nextErrors.cpf = "CPF inválido (verifique os dígitos verificadores).";
    }
    if (!lgpdConsent) {
      nextErrors.lgpd_consent = "Marque o aceite LGPD obrigatório para continuar.";
    }
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      setStatus("error");
      return;
    }

    setStatus("loading");
    setErrors({});

    try {
      const created = await onSubmitOrder({
        full_name: fullName,
        cpf,
        email,
        phone,
        address: {
          street,
          number,
          neighborhood,
          city,
          state: stateUf,
          zip_code: zipCode,
        },
        lgpd_consent: lgpdConsent,
        consent_version: consentVersion,
        items,
      });
      setOrderInfo(created);
      setStatus("success");
    } catch (err: unknown) {
      const apiError = err as { errors?: Array<{ field: string; message: string }> };
      const mapped: Record<string, string> = {};
      for (const item of apiError.errors ?? []) {
        mapped[item.field] = item.message;
      }
      setErrors(mapped);
      setStatus("error");
    }
  }

  return (
    <section data-ui-state={status}>
      {status === "loading" && (
        <div role="status">Gerando pedido e registrando aceite...</div>
      )}
      {status === "error" && (
        <div role="alert">
          {errors.cpf && <span data-field="cpf">{errors.cpf}</span>}
          {errors.lgpd_consent && (
            <span data-field="lgpd_consent">{errors.lgpd_consent}</span>
          )}
        </div>
      )}
      {status === "success" && orderInfo && (
        <div data-testid="order-created">
          Pedido {orderInfo.order_id} gerado em {orderInfo.consent_timestamp}.
        </div>
      )}

      <form onSubmit={handleSubmit} noValidate>
        <input
          name="full_name"
          placeholder="Nome completo"
          value={fullName}
          onChange={(e) => setFullName(e.target.value)}
        />
        <input
          name="cpf"
          placeholder="000.000.000-00"
          value={cpf}
          onChange={(e) => setCpf(formatCpfMask(e.target.value))}
          aria-invalid={Boolean(errors.cpf)}
        />
        <input
          name="email"
          type="email"
          placeholder="E-mail"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <input
          name="phone"
          placeholder="(62) 99999-9999"
          value={phone}
          onChange={(e) => setPhone(formatPhoneMask(e.target.value))}
        />
        <input
          name="zip_code"
          placeholder="00000-000"
          value={zipCode}
          onChange={(e) => setZipCode(formatCepMask(e.target.value))}
        />
        <input
          name="street"
          placeholder="Rua"
          value={street}
          onChange={(e) => setStreet(e.target.value)}
        />
        <input
          name="number"
          placeholder="Número"
          value={number}
          onChange={(e) => setNumber(e.target.value)}
        />
        <input
          name="neighborhood"
          placeholder="Bairro"
          value={neighborhood}
          onChange={(e) => setNeighborhood(e.target.value)}
        />
        <input
          name="city"
          placeholder="Cidade"
          value={city}
          onChange={(e) => setCity(e.target.value)}
        />
        <input
          name="state"
          maxLength={2}
          value={stateUf}
          onChange={(e) => setStateUf(e.target.value.toUpperCase())}
        />
        <label>
          <input
            type="checkbox"
            name="lgpd_consent"
            checked={lgpdConsent}
            onChange={(e) => setLgpdConsent(e.target.checked)}
            required
          />
          Aceito os termos LGPD ({consentVersion})
        </label>
        <button type="submit" disabled={status === "loading"}>
          Gerar pedido
        </button>
      </form>
    </section>
  );
};
