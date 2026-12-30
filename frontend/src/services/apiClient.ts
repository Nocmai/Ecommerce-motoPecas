/** Cliente HTTP comum com sessão, CSRF, request ID e erros da API tipados. */
export class ApiClientError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly requestId: string;

  constructor(
    status: number,
    code: string,
    message: string,
    requestId: string,
    public readonly payload: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

let csrfToken: string | null = null;

export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

export async function apiRequest<T>(
  path: string,
  init: RequestInit & { requestId?: string } = {}
): Promise<T> {
  const { requestId: providedRequestId, ...requestInit } = init;
  const requestId =
    providedRequestId ??
    (typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `req-${Date.now()}`);
  const method = (requestInit.method ?? 'GET').toUpperCase();
  const headers = new Headers(requestInit.headers);
  headers.set('Content-Type', 'application/json');
  headers.set('x-request-id', requestId);
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && csrfToken) {
    headers.set('X-CSRF-Token', csrfToken);
  }

  const response = await fetch(path, {
    ...requestInit,
    credentials: requestInit.credentials ?? 'include',
    headers,
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ApiClientError(
      response.status,
      payload.error ?? payload.code ?? 'API_ERROR',
      payload.message ?? 'Falha na comunicação com o servidor.',
      payload.requestId ?? payload.request_id ?? requestId,
      payload
    );
  }

  return payload as T;
}
