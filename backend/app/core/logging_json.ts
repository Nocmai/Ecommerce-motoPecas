// backend/app/core/logging_json.ts

/**
 * Contrato de logger JSON estruturado exigido pelo RNF-02.
 */
export interface StructuredLogger {
  info(payload: Record<string, unknown>): void;
  warn(payload: Record<string, unknown>): void;
  error?(payload: Record<string, unknown>): void;
}

const SENSITIVE_LOG_KEYS = new Set([
  'cpf',
  'telefone',
  'phone',
  'email',
  'endereco',
  'address',
  'password',
  'senha',
  'token',
  'csrf',
  'csrf_token',
]);

export function redactSensitiveLogValue(value: unknown, key = ''): unknown {
  if (SENSITIVE_LOG_KEYS.has(key.toLowerCase())) return '[REDACTED]';
  if (Array.isArray(value)) return value.map((item) => redactSensitiveLogValue(item));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([childKey, childValue]) =>
        [childKey, redactSensitiveLogValue(childValue, childKey)]
      )
    );
  }
  return value;
}

/**
 * Cria um logger JSON que emite eventos estruturados com timestamp garantido.
 */
export function createJsonLogger(): StructuredLogger {
  const emit = (level: 'info' | 'warn' | 'error', payload: Record<string, unknown>) => {
    const sanitized = redactSensitiveLogValue(payload) as Record<string, unknown>;
    const entry = {
      level,
      timestamp: sanitized.timestamp ?? new Date().toISOString(),
      ...sanitized,
    };
    console[level](JSON.stringify(entry));
  };

  return {
    info: (payload) => emit('info', payload),
    warn: (payload) => emit('warn', payload),
    error: (payload) => emit('error', payload),
  };
}
