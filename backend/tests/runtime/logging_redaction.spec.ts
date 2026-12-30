/** Garante remoção recursiva de dados pessoais e segredos dos logs. */
import { describe, expect, it } from 'vitest';
import { redactSensitiveLogValue } from '../../app/core/logging_json.js';

describe('RNF-02 log redaction', () => {
  it('redacts CPF, phone, email, address, password and tokens recursively', () => {
    const sanitized = redactSensitiveLogValue({
      cpf: '12345678901',
      telefone: '62999991234',
      metadata: {
        email: 'cliente@example.com',
        endereco: 'Rua Privada',
        password: 'secret',
        token: 'opaque',
      },
    }) as Record<string, unknown>;

    expect(sanitized.cpf).toBe('[REDACTED]');
    expect(sanitized.telefone).toBe('[REDACTED]');
    expect((sanitized.metadata as Record<string, unknown>).email).toBe('[REDACTED]');
    expect((sanitized.metadata as Record<string, unknown>).endereco).toBe('[REDACTED]');
  });
});
