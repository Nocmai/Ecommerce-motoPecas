import express from "express";
import { describe, expect, it, vi } from "vitest";
import { attachRequestId } from "../../app/core/request_id";
import { scheduleReservationExpirationJob } from "../../app/jobs/reservationExpirationScheduler";
import {
  createPostgresExpirationRepository,
  type ExpirationAuditEntry,
  type ExpirationRepository,
  type ExpirableOrderStatus,
  type ExpiredOrderItem,
  type JobRunRecord,
  type PgPoolLike,
  type PgTransactionClient,
} from "../../app/modules/jobs/expirationRepository";
import {
  createExpirationJobsRouter,
  type ExpressJobRequest,
} from "../../app/modules/jobs/expirationRouter";
import { expireReservationsService } from "../../app/modules/jobs/expireReservationsService";

const RNF02_FIELDS = [
  "request_id",
  "actor_id",
  "actor_role",
  "order_id",
  "event_type",
  "before_state",
  "after_state",
  "timestamp",
] as const;

function expectRnf02(entry: Record<string, unknown>) {
  for (const field of RNF02_FIELDS) {
    expect(entry).toHaveProperty(field);
  }
}

interface SimulatedOrder {
  orderId: string;
  status: string;
  createdAtMs: number;
  reservationExpiresAt?: string | null;
  pickupDeadlineAt?: string | null;
  paymentStatus?: 'PENDING' | 'PAID' | 'REFUND_PENDING' | 'REFUNDED';
  refundStatus?: string | null;
  items: ExpiredOrderItem[];
}

function createInMemoryExpirationRepo(
  initialOrders: SimulatedOrder[],
  initialStock: Array<[string, number]>
) {
  const orders = new Map(initialOrders.map((o) => [o.orderId, { ...o, items: [...o.items] }]));
  const stockBySku = new Map(initialStock);
  const expiredPaymentIntentOrders: string[] = [];
  const auditLogs: ExpirationAuditEntry[] = [];
  const jobRuns: JobRunRecord[] = [];
  const restoredOrder: string[] = [];

  const fakeTx = {} as PgTransactionClient;

  const repo: ExpirationRepository = {
    async withTransaction(fn) {
      return fn(fakeTx);
    },
    async findExpiredOrdersForUpdate(_tx, cutoffIso, batchSize) {
      const cutoffMs = new Date(cutoffIso).getTime();
      const thirtyMinMs = 30 * 60 * 1000;
      return Array.from(orders.values())
        .filter(
          (o) =>
            ((o.status === "PendentePix" ||
              o.status === "PendenteCartao" ||
              o.status === "AguardandoPagamento") &&
              o.paymentStatus !== 'PAID' &&
              o.paymentStatus !== 'REFUND_PENDING' &&
              (o.reservationExpiresAt
                ? Date.parse(o.reservationExpiresAt)
                : o.createdAtMs + thirtyMinMs) <= cutoffMs) ||
            (o.status === "PendenteRetirada" &&
              o.paymentStatus !== 'PAID' &&
              o.paymentStatus !== 'REFUND_PENDING' &&
              o.refundStatus !== 'PENDING' &&
              (o.reservationExpiresAt
                ? Date.parse(o.reservationExpiresAt)
                : o.createdAtMs + thirtyMinMs) <= cutoffMs) ||
            (o.status === "PendenteRetirada" &&
              o.paymentStatus === 'PAID' &&
              o.refundStatus !== 'PENDING' &&
              o.pickupDeadlineAt != null &&
              Date.parse(o.pickupDeadlineAt) <= cutoffMs)
        )
        .slice(0, batchSize)
        .map((o) => ({
          orderId: o.orderId,
          status: o.status as ExpirableOrderStatus,
          reservationExpiresAt: o.reservationExpiresAt,
          paymentStatus: o.paymentStatus ?? 'PENDING',
          items: o.items,
        }));
    },
    async cancelOrderIfPending(_tx, orderId) {
      const order = orders.get(orderId);
      if (
        !order ||
        (order.status !== "PendentePix" &&
          order.status !== "PendenteCartao" &&
          order.status !== "AguardandoPagamento" &&
          !(order.status === 'PendenteRetirada' && order.paymentStatus === 'PENDING')) ||
        order.paymentStatus === 'PAID' ||
        order.paymentStatus === 'REFUND_PENDING'
      ) {
        return false;
      }
      order.status = "Cancelado";
      return true;
    },
    async markPickupRefundPending(_tx, orderId) {
      const order = orders.get(orderId);
      if (
        !order ||
        order.status !== 'PendenteRetirada' ||
        order.paymentStatus !== 'PAID' ||
        order.refundStatus === 'PENDING'
      ) {
        return false;
      }
      order.paymentStatus = 'REFUND_PENDING';
      order.refundStatus = 'PENDING';
      return true;
    },
    async restoreStock(_tx, skuId, quantity) {
      restoredOrder.push(skuId);
      stockBySku.set(skuId, (stockBySku.get(skuId) ?? 0) + quantity);
    },
    async expirePendingPaymentIntents(_tx, orderId) {
      expiredPaymentIntentOrders.push(orderId);
    },
    async insertAuditLog(_tx, entry) {
      auditLogs.push(entry);
    },
    async recordJobRun(entry) {
      jobRuns.push(entry);
    },
    async listRecentJobRuns(limit) {
      return jobRuns.slice(0, limit);
    },
  };

  return {
    repo,
    orders,
    stockBySku,
    expiredPaymentIntentOrders,
    auditLogs,
    jobRuns,
    restoredOrder,
  };
}

describe("US07 — Expiração Automática de Reservas (30 min)", () => {
  const now = new Date("2026-12-25T20:00:00.000Z");
  const expiredAt = now.getTime() - 31 * 60 * 1000;
  const freshAt = now.getTime() - 10 * 60 * 1000;

  it("expira PendentePix e PendenteCartao > 30 min, devolve estoque e grava job_run_id, expired_count e duration_ms", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo, orders, stockBySku, expiredPaymentIntentOrders, auditLogs, jobRuns } =
      createInMemoryExpirationRepo(
        [
          {
            orderId: "ord-pix-exp",
            status: "PendentePix",
            createdAtMs: expiredAt,
            reservationExpiresAt: new Date(expiredAt + 20 * 60 * 1000).toISOString(),
            items: [{ skuId: "104", quantity: 2 }],
          },
          {
            orderId: "ord-card-exp",
            status: "PendenteCartao",
            createdAtMs: expiredAt,
            reservationExpiresAt: new Date(expiredAt + 20 * 60 * 1000).toISOString(),
            items: [{ skuId: "104", quantity: 1 }],
          },
          {
            orderId: "ord-pix-fresh",
            status: "PendentePix",
            createdAtMs: freshAt,
            items: [{ skuId: "104", quantity: 5 }],
          },
          {
            orderId: "ord-balcao",
            status: "PendenteRetirada",
            createdAtMs: expiredAt,
            items: [{ skuId: "104", quantity: 3 }],
          },
          {
            orderId: "ord-paid",
            status: "PagamentoAprovado",
            createdAtMs: expiredAt,
            items: [{ skuId: "104", quantity: 1 }],
          },
        ],
        [["104", 0]]
      );

    const result = await expireReservationsService(
      { requestId: "req-us07-01", now },
      repo,
      logger
    );

    expect(result.expiredCount).toBe(2);
    expect(result.canceledOrderIds).toEqual(["ord-pix-exp", "ord-card-exp"]);
    expect(result.refundPendingOrderIds).toEqual([]);
    expect(result.jobRunId).toBeTruthy();
    expect(result.durationMs).toBeGreaterThanOrEqual(0);

    expect(orders.get("ord-pix-exp")?.status).toBe("Cancelado");
    expect(orders.get("ord-card-exp")?.status).toBe("Cancelado");
    expect(orders.get("ord-pix-fresh")?.status).toBe("PendentePix");
    expect(orders.get("ord-balcao")?.status).toBe("PendenteRetirada");
    expect(orders.get("ord-paid")?.status).toBe("PagamentoAprovado");

    expect(stockBySku.get("104")).toBe(3);
    expect(expiredPaymentIntentOrders).toEqual(["ord-pix-exp", "ord-card-exp"]);

    expect(jobRuns).toHaveLength(1);
    expect(jobRuns[0]).toMatchObject({
      jobRunId: result.jobRunId,
      expiredCount: 2,
      status: "COMPLETED",
    });

    expect(jobRuns[0].durationMs).toBeGreaterThanOrEqual(0);

    expect(auditLogs).toHaveLength(2);
    expect(auditLogs[0]).toMatchObject({
      eventType: "RESERVATION_EXPIRED",
      beforeState: "PendentePix",
      afterState: "Cancelado",
      metadata: { job_run_id: result.jobRunId, restored_items: 1 },
    });

    // Verifica logs JSON estruturados (RNF-02) por pedido e resumo do job.
    expect(logger.info).toHaveBeenCalledTimes(3);
    for (const [entry] of logger.info.mock.calls) {
      expectRnf02(entry as Record<string, unknown>);
    }
    const summaryLog = logger.info.mock.calls[2][0] as Record<string, unknown>;
    expect(summaryLog.event_type).toBe("RESERVATION_EXPIRATION_JOB_COMPLETED");
    expect(summaryLog.job_run_id).toBe(result.jobRunId);
    expect(summaryLog.expired_count).toBe(2);
    expect(summaryLog.duration_ms).toBeGreaterThanOrEqual(0);
  });

  it("marca retirada paga vencida para estorno manual sem cancelar nem liberar estoque", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo, orders, stockBySku, restoredOrder, auditLogs } = createInMemoryExpirationRepo(
      [{
        orderId: 'ord-pickup-expired',
        status: 'PendenteRetirada',
        createdAtMs: expiredAt,
        pickupDeadlineAt: new Date(now.getTime() - 60_000).toISOString(),
        paymentStatus: 'PAID',
        items: [{ skuId: '104', quantity: 2 }],
      }],
      [['104', 0]]
    );

    const result = await expireReservationsService({ now }, repo, logger);

    expect(result.canceledOrderIds).toEqual([]);
    expect(result.refundPendingOrderIds).toEqual(['ord-pickup-expired']);
    expect(orders.get('ord-pickup-expired')).toMatchObject({
      status: 'PendenteRetirada',
      paymentStatus: 'REFUND_PENDING',
      refundStatus: 'PENDING',
    });
    expect(stockBySku.get('104')).toBe(0);
    expect(restoredOrder).toEqual([]);
    expect(auditLogs[0].eventType).toBe('PICKUP_EXPIRATION_REFUND_REQUIRED');
  });

  it("expira retirada BALCAO não paga após 30 min e devolve a reserva apenas uma vez", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo, orders, stockBySku, expiredPaymentIntentOrders, restoredOrder } =
      createInMemoryExpirationRepo(
        [{
          orderId: 'ord-pickup-unpaid-expired',
          status: 'PendenteRetirada',
          createdAtMs: expiredAt,
          reservationExpiresAt: new Date(expiredAt + 20 * 60 * 1000).toISOString(),
          paymentStatus: 'PENDING',
          items: [{ skuId: '104', quantity: 2 }],
        }],
        [['104', 0]]
      );

    const first = await expireReservationsService({ now }, repo, logger);
    const second = await expireReservationsService({ now }, repo, logger);

    expect(first.canceledOrderIds).toEqual(['ord-pickup-unpaid-expired']);
    expect(second.canceledOrderIds).toEqual([]);
    expect(orders.get('ord-pickup-unpaid-expired')?.status).toBe('Cancelado');
    expect(stockBySku.get('104')).toBe(2);
    expect(restoredOrder).toEqual(['104']);
    expect(expiredPaymentIntentOrders).toEqual(['ord-pickup-unpaid-expired']);
  });

  it("não devolve estoque de um pedido expirado sem reserva registrada", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo, stockBySku, auditLogs } = createInMemoryExpirationRepo(
      [{
        orderId: "ord-no-reservation",
        status: "AguardandoPagamento",
        createdAtMs: expiredAt,
        items: [{ skuId: "104", quantity: 2 }],
      }],
      [["104", 5]]
    );

    await expireReservationsService({ now }, repo, logger);

    expect(stockBySku.get("104")).toBe(5);
    expect(auditLogs[0].metadata?.restored_items).toBe(0);
  });

  it("não devolve estoque quando cancelOrderIfPending retorna false (corrida com webhook)", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo, stockBySku, auditLogs } = createInMemoryExpirationRepo(
      [
        {
          orderId: "ord-race-paid",
          status: "PendentePix",
          createdAtMs: expiredAt,
          items: [{ skuId: "104", quantity: 2 }],
        },
      ],
      [["104", 0]]
    );
    repo.cancelOrderIfPending = vi.fn().mockResolvedValue(false);

    const result = await expireReservationsService({ now }, repo, logger);

    expect(result.expiredCount).toBe(0);
    expect(stockBySku.get("104")).toBe(0);
    expect(auditLogs).toHaveLength(0);
    expectRnf02(logger.warn.mock.calls[0][0] as Record<string, unknown>);
    expect(logger.warn.mock.calls[0][0].event_type).toBe("RESERVATION_EXPIRATION_SKIPPED");
  });

  it("restaura múltiplos SKUs em ordem numérica crescente para evitar deadlocks", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo, restoredOrder } = createInMemoryExpirationRepo(
      [
        {
          orderId: "ord-multi",
          status: "AguardandoPagamento",
          createdAtMs: expiredAt,
          reservationExpiresAt: new Date(expiredAt + 20 * 60 * 1000).toISOString(),
          items: [
            { skuId: "100", quantity: 1 },
            { skuId: "2", quantity: 1 },
            { skuId: "15", quantity: 1 },
          ],
        },
      ],
      [
        ["2", 0],
        ["15", 0],
        ["100", 0],
      ]
    );

    await expireReservationsService({ now }, repo, logger);
    expect(restoredOrder).toEqual(["2", "15", "100"]);
  });

  it("createPostgresExpirationRepository usa SKIP LOCKED, sku_inventory, payment_intents e job_runs", async () => {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const release = vi.fn();
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes("FROM orders")) {
          return {
            rows: [{
              order_id: "ord-pg-exp",
              status: "PendentePix",
              reservation_expires_at: new Date(expiredAt + 20 * 60 * 1000),
            }],
            rowCount: 1,
          };
        }
        if (sql.includes("FROM order_items")) {
          return { rows: [{ sku_id: 104, quantity: 2 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      }),
      release,
    };
    const pool: PgPoolLike = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 1 };
      }),
      connect: vi.fn().mockResolvedValue(client),
    };

    const repo = createPostgresExpirationRepository(pool);
    const result = await expireReservationsService(
      { now },
      repo,
      { info: vi.fn(), warn: vi.fn() }
    );

    expect(result.expiredCount).toBe(1);
    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(queries.some((q) => q.sql.includes("FOR UPDATE SKIP LOCKED"))).toBe(true);
    expect(queries.some((q) => q.sql.includes("UPDATE sku_inventory"))).toBe(true);
    expect(queries.some((q) => q.sql.includes("UPDATE payment_intents"))).toBe(true);
    expect(queries.some((q) => q.sql.includes("INSERT INTO audit_logs") && q.sql.includes("::jsonb"))).toBe(
      true
    );
    expect(queries.some((q) => q.sql.includes("INSERT INTO job_runs"))).toBe(true);
  });

  it("roteador Express /jobs/expire-reservations aplica RBAC (admin only), Zod e propaga x-request-id", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    const { repo } = createInMemoryExpirationRepo(
      [
        {
          orderId: "ord-http-exp",
          status: "PendentePix",
          createdAtMs: expiredAt,
          items: [{ skuId: "104", quantity: 1 }],
        },
      ],
      [["104", 1]]
    );

    const app = express();
    app.use(express.json());
    app.use(attachRequestId);
    app.use((req: ExpressJobRequest, _res, next) => {
      const roleHeader = req.header("x-test-role");
      if (roleHeader) {
        req.user = {
          id: `usr-${roleHeader}`,
          role: roleHeader as "cliente" | "visitante" | "atendente" | "admin",
        };
      }
      next();
    });
    app.use("/jobs", createExpirationJobsRouter(repo, logger));

    const server = app.listen(0);
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const unauth = await fetch(`http://127.0.0.1:${port}/jobs/expire-reservations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(unauth.status).toBe(401);

      for (const deniedRole of ["cliente", "visitante", "atendente"]) {
        const forbidden = await fetch(`http://127.0.0.1:${port}/jobs/expire-reservations`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-test-role": deniedRole,
          },
          body: JSON.stringify({}),
        });
        expect(forbidden.status).toBe(403);
      }

      const invalid = await fetch(`http://127.0.0.1:${port}/jobs/expire-reservations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-test-role": "admin",
        },
        body: JSON.stringify({ batch_size: 9999 }),
      });
      expect(invalid.status).toBe(422);

      const ok = await fetch(`http://127.0.0.1:${port}/jobs/expire-reservations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-test-role": "admin",
          "x-request-id": "req-job-200",
        },
        body: JSON.stringify({ batch_size: 50 }),
      });
      const json = await ok.json();
      expect(ok.status).toBe(200);
      expect(ok.headers.get("x-request-id")).toBe("req-job-200");
      expect(json.expired_count).toBe(1);
      expect(json.job_run_id).toBeTruthy();

      const runsRes = await fetch(`http://127.0.0.1:${port}/jobs/expire-reservations/runs`, {
        headers: { "x-test-role": "admin" },
      });
      const runsJson = await runsRes.json();
      expect(runsRes.status).toBe(200);
      expect(runsJson.runs).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("scheduler impede execução sobreposta local (inFlight)", async () => {
    const logger = { info: vi.fn(), warn: vi.fn() };
    let resolveTx!: () => void;
    const { repo } = createInMemoryExpirationRepo([], []);
    repo.withTransaction = vi.fn(
      () =>
        new Promise<unknown>((resolve) => {
          resolveTx = () => resolve({ canceled: [], refundPending: [] });
        })
    ) as ExpirationRepository["withTransaction"];

    const handle = scheduleReservationExpirationJob(repo, logger, { intervalMs: 60_000 });
    const first = handle.runOnce();
    const second = await handle.runOnce();

    expect(second).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event_type: "RESERVATION_EXPIRATION_JOB_OVERLAP_SKIPPED" })
    );

    resolveTx();
    await first;
    handle.stop();
  });
});
