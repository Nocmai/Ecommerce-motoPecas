// Ponto único de exportação para o router, serviço e repositório de autenticação.
export {
  createAccountAuthRouter,
  createAccountCsrfMiddleware,
  createAccountSessionMiddleware,
  type AccountAuthOptions,
  type AccountAuthRequest,
} from './router.js';
export {
  createPostgresAuthRepository,
  type AuthAccount,
  type AuthRepository,
  type AuthSession,
} from './repository.js';
export {
  AccountAuthService,
  hashPassword,
  hashSessionSecret,
  verifyPassword,
  type IssuedSession,
  type PublicAccount,
} from './service.js';
