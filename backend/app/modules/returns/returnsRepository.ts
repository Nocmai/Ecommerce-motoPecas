import type { Pool, PoolClient } from 'pg';

export type ReturnRequestType = 'DEVOLUCAO' | 'TROCA';

export interface OrderForReturn {
  order_id: string;
  user_id: string | null;
  customer_ref?: string | null;
  status: string;
  delivered_at: string | null;
}

export interface ReturnRequestRecord {
  return_id: string;
  order_id: string;
  request_type: ReturnRequestType;
  status: 'SolicitacaoTroca';
  tracking_code: string;
  deadline_at: string;
}

export interface ReturnAuditEntry {
  request_id: string;
  actor_id: string | null;
  actor_role: 'cliente' | 'visitante' | 'atendente' | 'admin';
  order_id: string;
  event_type: 'RETURN_REQUEST_CREATED' | 'RETURN_WINDOW_EXPIRED' | 'RETURN_REQUEST_REJECTED';
  before_state: Record<string, unknown>;
  after_state: Record<string, unknown>;
}

export interface ReturnsRepository {
  withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T>;
  lockOrderForReturn(client: PoolClient, orderId: string): Promise<OrderForReturn | null>;
  findExistingReturnByOrderAndType(
    client: PoolClient,
    orderId: string,
    requestType: ReturnRequestType
  ): Promise<ReturnRequestRecord | null>;
  insertReturnRequest(
    client: PoolClient,
    params: {
      returnId: string;
      orderId: string;
      requestType: ReturnRequestType;
      reason: string;
      trackingCode: string;
      windowDaysLimit: 7 | 30;
      deadlineAtIso: string;
      actorId: string | null;
      actorRole: 'cliente' | 'visitante' | 'atendente' | 'admin';
    }
  ): Promise<ReturnRequestRecord>;
  transitionOrderToReturn(client: PoolClient, orderId: string): Promise<boolean>;
  appendAuditLog(client: PoolClient, entry: ReturnAuditEntry): Promise<void>;
}

/**
 * Repositório PostgreSQL da US09 com conexão dedicada e bloqueio FOR UPDATE
 * para impedir abertura concorrente duplicada ou fora da janela RN-02.
 */
export function createPostgresReturnsRepository(pool: Pool): ReturnsRepository {
  return {
    async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    async lockOrderForReturn(client: PoolClient, orderId: string): Promise<OrderForReturn | null> {
      const res = await client.query<OrderForReturn>(
        `SELECT order_id, user_id, customer_ref, status, delivered_at
         FROM orders
         WHERE order_id = $1::uuid
         FOR UPDATE`,
        [orderId]
      );
      return res.rows[0] ?? null;
    },

    async findExistingReturnByOrderAndType(
      client: PoolClient,
      orderId: string,
      requestType: ReturnRequestType
    ): Promise<ReturnRequestRecord | null> {
      const res = await client.query<ReturnRequestRecord>(
        `SELECT return_id, order_id, request_type, status, tracking_code, deadline_at
         FROM return_requests
         WHERE order_id = $1::uuid
           AND request_type = $2
           AND status = 'SolicitacaoTroca'
         LIMIT 1`,
        [orderId, requestType]
      );
      return res.rows[0] ?? null;
    },

    async insertReturnRequest(client, params): Promise<ReturnRequestRecord> {
      const res = await client.query<ReturnRequestRecord>(
        `INSERT INTO return_requests (
           return_id,
           order_id,
           request_type,
           status,
           reason,
           tracking_code,
           window_days_limit,
           deadline_at,
           actor_id,
           actor_role
         )
         VALUES ($1::uuid, $2::uuid, $3, 'SolicitacaoTroca', $4, $5, $6, $7::timestamptz, $8, $9)
         RETURNING return_id, order_id, request_type, status, tracking_code, deadline_at`,
        [
          params.returnId,
          params.orderId,
          params.requestType,
          params.reason,
          params.trackingCode,
          params.windowDaysLimit,
          params.deadlineAtIso,
          params.actorId,
          params.actorRole,
        ]
      );
      return res.rows[0];
    },

    async transitionOrderToReturn(client: PoolClient, orderId: string): Promise<boolean> {
      const res = await client.query(
        `UPDATE orders
         SET status = 'SolicitacaoTroca',
             updated_at = NOW()
         WHERE order_id = $1::uuid
           AND status = 'Entregue'`,
        [orderId]
      );
      return (res.rowCount ?? 0) === 1;
    },

    async appendAuditLog(client: PoolClient, entry: ReturnAuditEntry): Promise<void> {
      await client.query(
        `INSERT INTO audit_logs (
           request_id,
           actor_id,
           actor_role,
           order_id,
           event_type,
           before_state,
           after_state
         )
         VALUES ($1, $2, $3, $4::uuid, $5, $6::jsonb, $7::jsonb)`,
        [
          entry.request_id,
          entry.actor_id,
          entry.actor_role,
          entry.order_id,
          entry.event_type,
          JSON.stringify(entry.before_state),
          JSON.stringify(entry.after_state),
        ]
      );
    },
  };
}
