export type FulfillmentMode = "FRETE_NACIONAL" | "MOTOBOY" | "BALCAO";
export type CheckoutPaymentMethod = "PIX" | "CARD_INSTALLMENT" | "PICKUP";

const ALLOWED_FULFILLMENT_MODES: ReadonlySet<string> = new Set([
  "FRETE_NACIONAL",
  "MOTOBOY",
  "BALCAO",
]);

export interface CheckoutOrderPayload {
  customer_id?: string | null;
  full_name: string;
  cpf: string;
  email: string;
  phone: string;
  address: {
    street: string;
    number: string;
    complement?: string;
    neighborhood: string;
    city: string;
    state: string;
    zip_code: string;
  };
  lgpd_consent: boolean;
  consent_version: string;
  fulfillment_mode?: FulfillmentMode;
  payment_method?: CheckoutPaymentMethod;
  pay_on_pickup?: boolean;
  items: Array<{ sku_variant_id: string; quantity: number }>;
}

export interface CheckoutOrderValidationIssue {
  field:
    | "cpf"
    | "lgpd_consent"
    | "email"
    | "phone"
    | "address"
    | "full_name"
    | "street"
    | "number"
    | "neighborhood"
    | "city"
    | "state"
    | "zip_code"
    | "items"
    | "fulfillment_mode";
  code: string;
  message: string;
}

/**
 * Erro de regra de negócio RN-01: pagamento na retirada é restrito à modalidade BALCAO.
 */
export class PickupPaymentNotAllowedError extends Error {
  public readonly statusCode = 400;
  public readonly code = "PICKUP_PAYMENT_NOT_ALLOWED";

  constructor(message = "Pagamento na retirada é permitido apenas para pedidos com modalidade BALCAO.") {
    super(message);
    this.name = "PickupPaymentNotAllowedError";
  }
}

export class CheckoutOrderValidationError extends Error {
  public readonly statusCode = 422;
  public readonly issues: CheckoutOrderValidationIssue[];

  constructor(issues: CheckoutOrderValidationIssue[]) {
    super("Falha na validação cadastral ou de aceite LGPD em POST /checkout/orders.");
    this.name = "CheckoutOrderValidationError";
    this.issues = issues;
  }
}

export function onlyDigits(value: string): string {
  return value.replace(/\D/g, "");
}

export function maskCpfForLog(rawCpf: string): string {
  const digits = onlyDigits(rawCpf);
  if (digits.length !== 11) return "***.***.***-**";
  return `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**`;
}

export function validateCpfCheckDigits(rawCpf: string): boolean {
  const cpf = onlyDigits(rawCpf);
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) {
    return false;
  }

  let sum = 0;
  for (let i = 0; i < 9; i += 1) {
    sum += Number(cpf[i]) * (10 - i);
  }
  let dv1 = (sum * 10) % 11;
  if (dv1 === 10) dv1 = 0;
  if (dv1 !== Number(cpf[9])) return false;

  sum = 0;
  for (let i = 0; i < 10; i += 1) {
    sum += Number(cpf[i]) * (11 - i);
  }
  let dv2 = (sum * 10) % 11;
  if (dv2 === 10) dv2 = 0;
  return dv2 === Number(cpf[10]);
}

/**
 * Valida os dados cadastrais, aceite LGPD (US05a) e restrição RN-01 para pagamento na retirada.
 *
 * @throws {CheckoutOrderValidationError} HTTP 422 quando houver campos inválidos ou aceite ausente.
 * @throws {PickupPaymentNotAllowedError} HTTP 400 quando pagamento na retirada for solicitado fora de BALCAO.
 */
export function validateCheckoutOrderPayload(
  payload: Partial<CheckoutOrderPayload>,
): {
  cpfNormalized: string;
  emailNormalized: string;
  phoneNormalized: string;
  zipNormalized: string;
  consentVersion: string;
  fulfillmentMode?: FulfillmentMode;
  paymentMethod?: CheckoutPaymentMethod;
} {
  const issues: CheckoutOrderValidationIssue[] = [];
  const cpfNormalized = onlyDigits(payload.cpf ?? "");
  const emailNormalized = (payload.email ?? "").trim().toLowerCase();
  const phoneNormalized = onlyDigits(payload.phone ?? "");
  const zipNormalized = onlyDigits(payload.address?.zip_code ?? "");
  const consentVersion = (payload.consent_version ?? "").trim();

  if (
    payload.fulfillment_mode !== undefined &&
    !ALLOWED_FULFILLMENT_MODES.has(payload.fulfillment_mode)
  ) {
    issues.push({
      field: "fulfillment_mode",
      code: "INVALID_FULFILLMENT_MODE",
      message: "Modalidade deve ser FRETE_NACIONAL, MOTOBOY ou BALCAO.",
    });
  }

  if (!payload.full_name || payload.full_name.trim().length < 3) {
    issues.push({ field: "full_name", code: "INVALID_FULL_NAME", message: "Nome completo obrigatório." });
  }

  if (!validateCpfCheckDigits(cpfNormalized)) {
    issues.push({ field: "cpf", code: "INVALID_CPF", message: "CPF inválido." });
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailNormalized)) {
    issues.push({ field: "email", code: "INVALID_EMAIL", message: "E-mail inválido." });
  }

  if (phoneNormalized.length < 10 || phoneNormalized.length > 11) {
    issues.push({ field: "phone", code: "INVALID_PHONE", message: "Telefone inválido." });
  }

  const addr = payload.address;
  if (!addr) {
    issues.push({ field: "address", code: "INVALID_ADDRESS", message: "Informe o endereço completo." });
  } else {
    if (!addr.street?.trim()) {
      issues.push({ field: "street", code: "INVALID_STREET", message: "Informe o logradouro." });
    }
    if (!addr.number?.trim()) {
      issues.push({ field: "number", code: "INVALID_ADDRESS_NUMBER", message: "Informe o número do endereço." });
    }
    if (!addr.neighborhood?.trim()) {
      issues.push({ field: "neighborhood", code: "INVALID_NEIGHBORHOOD", message: "Informe o bairro." });
    }
    if (!addr.city?.trim()) {
      issues.push({ field: "city", code: "INVALID_CITY", message: "Informe a cidade." });
    }
    if (addr.state?.trim().length !== 2) {
      issues.push({ field: "state", code: "INVALID_STATE", message: "Informe a UF com 2 letras." });
    }
    if (zipNormalized.length !== 8) {
      issues.push({ field: "zip_code", code: "INVALID_ZIP_CODE", message: "O CEP deve conter 8 números." });
    }
  }

  if (payload.lgpd_consent !== true || !consentVersion) {
    issues.push({
      field: "lgpd_consent",
      code: "LGPD_CONSENT_REQUIRED",
      message: "Aceite LGPD obrigatório para gerar o pedido.",
    });
  }

  if (!Array.isArray(payload.items) || payload.items.length === 0) {
    issues.push({ field: "items", code: "EMPTY_ITEMS", message: "Carrinho sem itens." });
  }

  if (issues.length > 0) {
    throw new CheckoutOrderValidationError(issues);
  }

  // RN-01: pagamento na retirada é exclusivamente permitido na modalidade BALCAO.
  const requestsPickupPayment =
    payload.payment_method === "PICKUP" || payload.pay_on_pickup === true;
  if (requestsPickupPayment && payload.fulfillment_mode !== "BALCAO") {
    throw new PickupPaymentNotAllowedError();
  }

  return {
    cpfNormalized,
    emailNormalized,
    phoneNormalized,
    zipNormalized,
    consentVersion,
    fulfillmentMode: payload.fulfillment_mode,
    paymentMethod: payload.payment_method ?? (payload.pay_on_pickup ? "PICKUP" : undefined),
  };
}
