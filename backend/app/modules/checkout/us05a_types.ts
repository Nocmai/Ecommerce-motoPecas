/** Tipos compartilhados pelo cadastro do cliente e pelo consentimento LGPD no checkout. */
export interface CheckoutAddress {
  street: string;
  number: string;
  complement?: string;
  neighborhood: string;
  city: string;
  state: string;
  zipCode: string;
}

export interface CheckoutCustomerInput {
  customerId?: string | null;
  fullName: string;
  cpf: string;
  email: string;
  phone: string;
  address: CheckoutAddress;
  lgpdConsent: boolean;
  consentVersion: string;
}

export interface CheckoutConsentRecord {
  id: string;
  customerId: string | null;
  cpfNormalized: string;
  emailNormalized: string;
  phoneNormalized: string;
  addressJson: CheckoutAddress;
  consentVersion: string;
  consentTimestamp: string;
  requestId: string;
}

export interface FieldValidationError {
  field: "cpf" | "lgpd_consent" | "email" | "phone" | "address" | "full_name";
  code: string;
  message: string;
}

export class CheckoutValidationError extends Error {
  public readonly statusCode = 422;
  public readonly errors: FieldValidationError[];

  constructor(errors: FieldValidationError[]) {
    super("Dados cadastrais ou aceite LGPD inválidos no checkout.");
    this.name = "CheckoutValidationError";
    this.errors = errors;
  }
}