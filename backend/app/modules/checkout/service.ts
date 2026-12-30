/** Reserva estoque em transação, tenta novamente conflitos concorrentes e registra auditoria. */
import { Pool } from 'pg';
import { CheckoutStockRepository } from './repository';

export interface ReserveItemInput {
  skuId: number;
  quantity: number;
}

export interface ReserveStockCommand {
  requestId: string;
  actorId: string;
  actorRole: 'cliente' | 'visitante' | 'atendente' | 'admin';
  channel: 'GUEST' | 'ACCOUNT';
  items: ReserveItemInput[];
  orderId: string;
}

export interface ReserveStockResult {
  orderId: string;
  status: 'AguardandoPagamento';
  reservations: Array<{
    skuId: number;
    reservedQuantity: number;
    remainingQuantity: number;
    version: number;
  }>;
}

export class OutOfStockConflictError extends Error {
  public readonly code = 'OUT_OF_STOCK';
  public readonly statusCode = 409;
  public readonly attempts: number;

  constructor(message: string, attempts: number) {
    super(message);
    this.name = 'OutOfStockConflictError';
    this.attempts = attempts;
  }
}

export class OrderReservationConflictError extends Error {
  public readonly code = 'ORDER_RESERVATION_CONFLICT';
  public readonly statusCode = 409;

  constructor() {
    super('Pedido inválido, já reservado ou não pertence ao usuário autenticado.');
    this.name = 'OrderReservationConflictError';
  }
}

export class CheckoutStockService {
  private readonly maxRetries = 3;

  constructor(
    private readonly pool: Pool,
    private readonly repo: CheckoutStockRepository,
    private readonly logger: (payload: Record<string, unknown>) => void = (p) =>
      console.info(JSON.stringify(p))
  ) {}

  async reserveStock(cmd: ReserveStockCommand): Promise<ReserveStockResult> {
    if (!cmd.orderId) {
      throw new OrderReservationConflictError();
    }

    const normalizedItems = this.mergeItems(cmd.items);
    let lastConflictReason = 'OPTIMISTIC_VERSION_MISMATCH';

    for (let attempt = 1; attempt <= this.maxRetries; attempt++) {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');

        const skuIds = normalizedItems.map((i) => i.skuId);
        const currentRows = await this.repo.findSkusForReservation(client, skuIds);
        const rowMap = new Map(currentRows.map((r) => [r.skuId, r]));

        const reservations: ReserveStockResult['reservations'] = [];
        const beforeStates: Array<Record<string, unknown>> = [];
        const afterStates: Array<Record<string, unknown>> = [];
        let hasConflict = false;

        for (const item of normalizedItems) {
          const current = rowMap.get(item.skuId);
          if (!current || current.quantity < item.quantity) {
            hasConflict = true;
            lastConflictReason = 'INSUFFICIENT_QUANTITY';
            break;
          }

          const updated = await this.repo.decrementWithOptimisticLock(client, {
            skuId: item.skuId,
            expectedVersion: current.version,
            requestedQty: item.quantity,
          });

          if (!updated) {
            hasConflict = true;
            lastConflictReason = 'OPTIMISTIC_VERSION_MISMATCH';
            break;
          }

          beforeStates.push({
            sku_id: current.skuId,
            quantity: current.quantity,
            version: current.version,
          });
          afterStates.push({
            sku_id: current.skuId,
            quantity: updated.newQuantity,
            version: updated.newVersion,
          });
          reservations.push({
            skuId: current.skuId,
            reservedQuantity: item.quantity,
            remainingQuantity: updated.newQuantity,
            version: updated.newVersion,
          });
        }

        if (hasConflict) {
          await client.query('ROLLBACK');

          if (attempt < this.maxRetries) {
            await new Promise((resolve) => setTimeout(resolve, 25 * 2 ** (attempt - 1)));
            continue;
          }

          await this.recordConflictAudit(cmd, attempt, lastConflictReason);
          throw new OutOfStockConflictError(
            'Conflito de estoque após até 3 tentativas de retry.',
            attempt
          );
        }

        const orderId = cmd.orderId;
        const attached = await this.repo.attachReservedItemsToOrder(client, {
          orderId,
          customerRef: cmd.actorId,
          channel: cmd.channel,
          items: normalizedItems,
        });
        if (!attached) {
          throw new OrderReservationConflictError();
        }

        await this.repo.appendAuditLog(client, {
          requestId: cmd.requestId,
          actorId: cmd.actorId,
          actorRole: cmd.actorRole,
          orderId,
          eventType: 'STOCK_SOFT_LOCK_RESERVED',
          beforeState: { items: beforeStates, order_status: null },
          afterState: { items: afterStates, order_status: 'AguardandoPagamento' },
          metadata: { attempt },
        });

        await client.query('COMMIT');

        this.logger({
          request_id: cmd.requestId,
          actor_id: cmd.actorId,
          actor_role: cmd.actorRole,
          order_id: orderId,
          event_type: 'STOCK_SOFT_LOCK_RESERVED',
          before_state: 'Checkout',
          after_state: 'AguardandoPagamento',
          attempt,
          timestamp: new Date().toISOString(),
        });

        return { orderId, status: 'AguardandoPagamento', reservations };
      } catch (err) {
        if (err instanceof OutOfStockConflictError) {
          throw err;
        }
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }

    throw new OutOfStockConflictError('Conflito de estoque esgotado.', this.maxRetries);
  }

  private async recordConflictAudit(
    cmd: ReserveStockCommand,
    attempts: number,
    reason: string
  ): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await this.repo.appendAuditLog(client, {
        requestId: cmd.requestId,
        actorId: cmd.actorId,
        actorRole: cmd.actorRole,
        orderId: null,
        eventType: 'STOCK_RESERVATION_CONFLICT',
        beforeState: { status: 'Checkout' },
        afterState: { status: 'Checkout', code: 'OUT_OF_STOCK' },
        metadata: { attempts, reason, items: cmd.items },
      });
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    this.logger({
      request_id: cmd.requestId,
      actor_id: cmd.actorId,
      actor_role: cmd.actorRole,
      order_id: null,
      event_type: 'STOCK_RESERVATION_CONFLICT',
      before_state: 'Checkout',
      after_state: 'OUT_OF_STOCK',
      attempts,
      reason,
      timestamp: new Date().toISOString(),
    });
  }

  private mergeItems(items: ReserveItemInput[]): ReserveItemInput[] {
    const map = new Map<number, number>();
    for (const item of items) {
      map.set(item.skuId, (map.get(item.skuId) ?? 0) + item.quantity);
    }
    return Array.from(map.entries()).map(([skuId, quantity]) => ({ skuId, quantity }));
  }
}
