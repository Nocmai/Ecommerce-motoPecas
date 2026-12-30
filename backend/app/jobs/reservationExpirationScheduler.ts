import type { ExpirationRepository } from "../modules/jobs/expirationRepository";
import {
  expireReservationsService,
  type ExpireReservationsResult,
  type StructuredLogger,
} from "../modules/jobs/expireReservationsService";

export interface ReservationExpirationSchedulerOptions {
  /** Intervalo entre varreduras em milissegundos (padrão: 60.000 ms). */
  intervalMs?: number;
  /** Tamanho máximo do lote processado por execução (padrão: 100). */
  batchSize?: number;
}

export interface ReservationExpirationSchedulerHandle {
  /** Dispara um ciclo manualmente respeitando o bloqueio contra sobreposição. */
  runOnce(): Promise<ExpireReservationsResult | null>;
  /** Encerra o agendamento periódico. */
  stop(): void;
}

/**
 * Agendador periódico da US07 com proteção contra sobreposição local (`inFlight`).
 * Em múltiplas instâncias, a exclusão mútua é garantida no PostgreSQL via SKIP LOCKED.
 */
export function scheduleReservationExpirationJob(
  repo: ExpirationRepository,
  logger: StructuredLogger,
  options: ReservationExpirationSchedulerOptions = {}
): ReservationExpirationSchedulerHandle {
  const intervalMs = options.intervalMs ?? 60_000;
  const batchSize = options.batchSize ?? 100;
  let inFlight = false;

  async function runOnce(): Promise<ExpireReservationsResult | null> {
    if (inFlight) {
      logger.warn({
        request_id: "scheduler-skip",
        actor_id: "scheduler",
        actor_role: "system",
        order_id: null,
        event_type: "RESERVATION_EXPIRATION_JOB_OVERLAP_SKIPPED",
        before_state: null,
        after_state: null,
        timestamp: new Date().toISOString(),
      });
      return null;
    }

    inFlight = true;
    try {
      return await expireReservationsService(
        { actorId: "scheduler", actorRole: "system", batchSize },
        repo,
        logger
      );
    } finally {
      inFlight = false;
    }
  }

  const timer = setInterval(() => {
    void runOnce().catch((err: unknown) => {
      logger.warn({
        request_id: "scheduler",
        actor_id: "scheduler",
        actor_role: "system",
        order_id: null,
        event_type: "RESERVATION_EXPIRATION_JOB_FAILED",
        message: err instanceof Error ? err.message : String(err),
        timestamp: new Date().toISOString(),
      });
    });
  }, intervalMs);

  // Não impede o encerramento gracioso do processo Node em shutdown/testes.
  if (typeof timer.unref === "function") {
    timer.unref();
  }

  return {
    runOnce,
    stop: () => clearInterval(timer),
  };
}
