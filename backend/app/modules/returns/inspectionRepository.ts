import type { Pool, PoolClient } from 'pg';

export interface ReturnOrderForInspection {
  return_id: string;
  order_id: string;
  order_status: string;
  return_status: string;
  total_cents: number;
}

export interface ReturnInspectionRecord {
  inspection_id: string;
  return_id: string;
  order_id: string;
  has_discrepancy: boolean;
  discrepancy_notes: string | null;
  inspected_by: string;
  inspector_role: 'atendente' | 'admin';
  created_at: string;
}

export interface ExchangeVoucherRecord {
  voucher_id: string;
  code: string;
  order_id: string;
  owner_id?: string | null;
  return_id: string;
  initial_amount_cents: number;
  remaining_amount_cents: number;
  expires_at: string;
  status: 'ACTIVE' | 'EXHAUSTED' | 'EXPIRED' | 'BLOCKED';
}

export interface VoucherRedemptionRecord {
  redemption_id: string;
  voucher_id: string;
  target_order_id: string | null;
  amount_cents: number;
  remaining_after_cents: number;
  idempotency_key: string | null;
  redeemed_by: string;
  created_at: string;
}

export interface InspectionAuditEntry {
  request_id: string;
  actor_id: string;
  actor_role: 'cliente' | 'visitante' | 'atendente' | 'admin';
  order_id: string;
  event_type:
    | 'INSPECTION_APPROVED_VOUCHER_ISSUED'
    | 'INSPECTION_DISCREPANCY_AUDIT_LOCK'
    | 'INSPECTION_REJECTED_STATE'
    | 'VOUCHER_PARTIALLY_REDEEMED'
    | 'VOUCHER_EXHAUSTED'
    | 'VOUCHER_REDEMPTION_REJECTED';
  before_state: Record<string, unknown>;
  after_state: Record<string, unknown>;
}

export interface InspectionRepository {
  withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T>;
  lockReturnAndOrder(
    client: PoolClient,
    returnId: string
  ): Promise<ReturnOrderForInspection | null>;
  findInspectionByReturnId?(
    client: PoolClient,
    returnId: string
  ): Promise<ReturnInspectionRecord | null>;
  findVoucherByReturnId(
    client: PoolClient,
    returnId: string
  ): Promise<ExchangeVoucherRecord | null>;
  findVoucherByCode?(code: string): Promise<ExchangeVoucherRecord | null>;
  findVoucherByCodeForUpdate?(
    client: PoolClient,
    code: string
  ): Promise<ExchangeVoucherRecord | null>;
  findRedemptionByIdempotencyKey?(
    client: PoolClient,
    idempotencyKey: string
  ): Promise<VoucherRedemptionRecord | null>;
  insertInspection(
    client: PoolClient,
    params: {
      inspectionId: string;
      returnId: string;
      orderId: string;
      hasDiscrepancy: boolean;
      discrepancyNotes: string | null;
      inspectedBy: string;
      inspectorRole: 'atendente' | 'admin';
    }
  ): Promise<void>;
  transitionOrderAndReturn(
    client: PoolClient,
    params: {
      orderId: string;
      returnId: string;
      orderStatus: 'EmAuditoria' | 'VoucherEmitido';
      returnStatus: 'EmConferencia';
    }
  ): Promise<boolean>;
  insertVoucher(
    client: PoolClient,
    params: {
      voucherId: string;
      code: string;
      orderId: string;
      returnId: string;
      amountCents: number;
      expiresAtIso: string;
    }
  ): Promise<ExchangeVoucherRecord>;
  applyVoucherRedemption?(
    client: PoolClient,
    params: {
      redemptionId: string;
      voucherId: string;
      targetOrderId: string | null;
      amountCents: number;
      nextStatus: 'ACTIVE' | 'EXHAUSTED';
      idempotencyKey: string | null;
      redeemedBy: string;
    }
  ): Promise<{ voucher: ExchangeVoucherRecord; redemption: VoucherRedemptionRecord } | null>;
  markVoucherExpired?(client: PoolClient, voucherId: string): Promise<void>;
  appendAuditLog(client: PoolClient, entry: InspectionAuditEntry): Promise<void>;
}

function normalizeVoucherRow(row: {
  voucher_id: string;
  code: string;
  order_id: string;
  owner_id?: string | null;
  return_id: string;
  initial_amount_cents: number | string;
  remaining_amount_cents: number | string;
  expires_at: Date | string;
  status: 'ACTIVE' | 'EXHAUSTED' | 'EXPIRED' | 'BLOCKED';
}): ExchangeVoucherRecord {
  return {
    voucher_id: row.voucher_id,
    code: row.code,
    order_id: row.order_id,
    ...(row.owner_id !== undefined ? { owner_id: row.owner_id } : {}),
    return_id: row.return_id,
    initial_amount_cents: Number(row.initial_amount_cents),
    remaining_amount_cents: Number(row.remaining_amount_cents),
    expires_at:
      row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at),
    status: row.status,
  };
}

/**
 * Repositório PostgreSQL da US10 com bloqueio transacional em `return_requests` e `orders`
 * para garantir emissão única de vale-troca, uso parcial atômico ou bloqueio em `EmAuditoria`.
 */
export function createPostgresInspectionRepository(pool: Pool): InspectionRepository {
  return {
    async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },

    async lockReturnAndOrder(
      client: PoolClient,
      returnId: string
    ): Promise<ReturnOrderForInspection | null> {
      const res = await client.query<ReturnOrderForInspection>(
        `SELECT
           rr.return_id,
           rr.order_id,
           rr.status AS return_status,
           o.status AS order_status,
           o.total_cents
         FROM return_requests rr
         INNER JOIN orders o ON o.order_id = rr.order_id
         WHERE rr.return_id = $1::uuid
         FOR UPDATE OF rr, o`,
        [returnId]
      );
      const row = res.rows[0];
      if (!row) {
        return null;
      }
      return {
        ...row,
        total_cents: Number(row.total_cents),
      };
    },

    async findInspectionByReturnId(
      client: PoolClient,
      returnId: string
    ): Promise<ReturnInspectionRecord | null> {
      const res = await client.query<{
        inspection_id: string;
        return_id: string;
        order_id: string;
        has_discrepancy: boolean;
        discrepancy_notes: string | null;
        inspected_by: string;
        inspector_role: 'atendente' | 'admin';
        created_at: Date | string;
      }>(
        `SELECT
           inspection_id,
           return_id,
           order_id,
           has_discrepancy,
           discrepancy_notes,
           inspected_by,
           inspector_role,
           created_at
         FROM return_inspections
         WHERE return_id = $1::uuid
         LIMIT 1`,
        [returnId]
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        ...row,
        created_at:
          row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      };
    },

    async findVoucherByReturnId(
      client: PoolClient,
      returnId: string
    ): Promise<ExchangeVoucherRecord | null> {
      const res = await client.query<{
        voucher_id: string;
        code: string;
        order_id: string;
        return_id: string;
        initial_amount_cents: number | string;
        remaining_amount_cents: number | string;
        expires_at: Date | string;
        status: 'ACTIVE' | 'EXHAUSTED' | 'EXPIRED' | 'BLOCKED';
      }>(
        `SELECT
           voucher_id,
           code,
           order_id,
           return_id,
           initial_amount_cents,
           remaining_amount_cents,
           expires_at,
           status
         FROM exchange_vouchers
         WHERE return_id = $1::uuid
         LIMIT 1`,
        [returnId]
      );
      return res.rows[0] ? normalizeVoucherRow(res.rows[0]) : null;
    },

    async findVoucherByCode(code: string): Promise<ExchangeVoucherRecord | null> {
      const res = await pool.query<{
        voucher_id: string;
        code: string;
        order_id: string;
        owner_id: string | null;
        return_id: string;
        initial_amount_cents: number | string;
        remaining_amount_cents: number | string;
        expires_at: Date | string;
        status: 'ACTIVE' | 'EXHAUSTED' | 'EXPIRED' | 'BLOCKED';
      }>(
        `SELECT
           v.voucher_id,
           v.code,
           v.order_id,
           COALESCE(o.user_id, NULLIF(o.customer_ref, 'guest')) AS owner_id,
           v.return_id,
           v.initial_amount_cents,
           v.remaining_amount_cents,
           v.expires_at,
           v.status
         FROM exchange_vouchers v
         INNER JOIN orders o ON o.order_id = v.order_id
         WHERE v.code = $1
         LIMIT 1`,
        [code]
      );
      return res.rows[0] ? normalizeVoucherRow(res.rows[0]) : null;
    },

    async findVoucherByCodeForUpdate(
      client: PoolClient,
      code: string
    ): Promise<ExchangeVoucherRecord | null> {
      const res = await client.query<{
        voucher_id: string;
        code: string;
        order_id: string;
        owner_id: string | null;
        return_id: string;
        initial_amount_cents: number | string;
        remaining_amount_cents: number | string;
        expires_at: Date | string;
        status: 'ACTIVE' | 'EXHAUSTED' | 'EXPIRED' | 'BLOCKED';
      }>(
        `SELECT
           v.voucher_id,
           v.code,
           v.order_id,
           COALESCE(o.user_id, NULLIF(o.customer_ref, 'guest')) AS owner_id,
           v.return_id,
           v.initial_amount_cents,
           v.remaining_amount_cents,
           v.expires_at,
           v.status
         FROM exchange_vouchers v
         INNER JOIN orders o ON o.order_id = v.order_id
         WHERE v.code = $1
         FOR UPDATE OF v`,
        [code]
      );
      return res.rows[0] ? normalizeVoucherRow(res.rows[0]) : null;
    },

    async findRedemptionByIdempotencyKey(
      client: PoolClient,
      idempotencyKey: string
    ): Promise<VoucherRedemptionRecord | null> {
      const res = await client.query<{
        redemption_id: string;
        voucher_id: string;
        target_order_id: string | null;
        amount_cents: number | string;
        remaining_after_cents: number | string;
        idempotency_key: string | null;
        redeemed_by: string;
        created_at: Date | string;
      }>(
        `SELECT
           redemption_id,
           voucher_id,
           target_order_id,
           amount_cents,
           remaining_after_cents,
           idempotency_key,
           redeemed_by,
           created_at
         FROM voucher_redemptions
         WHERE idempotency_key = $1
         LIMIT 1`,
        [idempotencyKey]
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        ...row,
        amount_cents: Number(row.amount_cents),
        remaining_after_cents: Number(row.remaining_after_cents),
        created_at:
          row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      };
    },

    async insertInspection(client, params): Promise<void> {
      await client.query(
        `INSERT INTO return_inspections (
           inspection_id,
           return_id,
           order_id,
           has_discrepancy,
           discrepancy_notes,
           inspected_by,
           inspector_role
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7)`,
        [
          params.inspectionId,
          params.returnId,
          params.orderId,
          params.hasDiscrepancy,
          params.discrepancyNotes,
          params.inspectedBy,
          params.inspectorRole,
        ]
      );
    },

    async transitionOrderAndReturn(client, params): Promise<boolean> {
      const rrUpdate = await client.query(
        `UPDATE return_requests
         SET status = $2,
             updated_at = NOW()
         WHERE return_id = $1::uuid
           AND status IN ('SolicitacaoTroca', 'EmConferencia')`,
        [params.returnId, params.returnStatus]
      );
      if ((rrUpdate.rowCount ?? 0) !== 1) {
        return false;
      }

      const orderUpdate = await client.query(
        `UPDATE orders
         SET status = $2,
             updated_at = NOW()
         WHERE order_id = $1::uuid
           AND status IN ('SolicitacaoTroca', 'EmConferencia')`,
        [params.orderId, params.orderStatus]
      );
      return (orderUpdate.rowCount ?? 0) === 1;
    },

    async insertVoucher(client, params): Promise<ExchangeVoucherRecord> {
      const res = await client.query<{
        voucher_id: string;
        code: string;
        order_id: string;
        return_id: string;
        initial_amount_cents: number | string;
        remaining_amount_cents: number | string;
        expires_at: Date | string;
        status: 'ACTIVE' | 'EXHAUSTED' | 'EXPIRED' | 'BLOCKED';
      }>(
        `INSERT INTO exchange_vouchers (
           voucher_id,
           code,
           order_id,
           return_id,
           initial_amount_cents,
           remaining_amount_cents,
           expires_at,
           status
         )
         VALUES ($1::uuid, $2, $3::uuid, $4::uuid, $5, $5, $6::timestamptz, 'ACTIVE')
         RETURNING
           voucher_id,
           code,
           order_id,
           return_id,
           initial_amount_cents,
           remaining_amount_cents,
           expires_at,
           status`,
        [
          params.voucherId,
          params.code,
          params.orderId,
          params.returnId,
          params.amountCents,
          params.expiresAtIso,
        ]
      );
      return normalizeVoucherRow(res.rows[0]);
    },

    async applyVoucherRedemption(client, params) {
      // Débito atômico garante RNF-01: saldo residual nunca fica negativo sob concorrência.
      const updated = await client.query<{
        voucher_id: string;
        code: string;
        order_id: string;
        return_id: string;
        initial_amount_cents: number | string;
        remaining_amount_cents: number | string;
        expires_at: Date | string;
        status: 'ACTIVE' | 'EXHAUSTED' | 'EXPIRED' | 'BLOCKED';
      }>(
        `UPDATE exchange_vouchers
         SET remaining_amount_cents = remaining_amount_cents - $2,
             status = $3,
             updated_at = NOW()
         WHERE voucher_id = $1::uuid
           AND status = 'ACTIVE'
           AND remaining_amount_cents >= $2
         RETURNING
           voucher_id,
           code,
           order_id,
           return_id,
           initial_amount_cents,
           remaining_amount_cents,
           expires_at,
           status`,
        [params.voucherId, params.amountCents, params.nextStatus]
      );

      if ((updated.rowCount ?? 0) !== 1) {
        return null;
      }

      const voucher = normalizeVoucherRow(updated.rows[0]);

      const redemptionRes = await client.query<{
        redemption_id: string;
        voucher_id: string;
        target_order_id: string | null;
        amount_cents: number | string;
        remaining_after_cents: number | string;
        idempotency_key: string | null;
        redeemed_by: string;
        created_at: Date | string;
      }>(
        `INSERT INTO voucher_redemptions (
           redemption_id,
           voucher_id,
           target_order_id,
           amount_cents,
           remaining_after_cents,
           idempotency_key,
           redeemed_by
         )
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7)
         RETURNING
           redemption_id,
           voucher_id,
           target_order_id,
           amount_cents,
           remaining_after_cents,
           idempotency_key,
           redeemed_by,
           created_at`,
        [
          params.redemptionId,
          params.voucherId,
          params.targetOrderId,
          params.amountCents,
          voucher.remaining_amount_cents,
          params.idempotencyKey,
          params.redeemedBy,
        ]
      );

      const redemptionRow = redemptionRes.rows[0];
      return {
        voucher,
        redemption: {
          ...redemptionRow,
          amount_cents: Number(redemptionRow.amount_cents),
          remaining_after_cents: Number(redemptionRow.remaining_after_cents),
          created_at:
            redemptionRow.created_at instanceof Date
              ? redemptionRow.created_at.toISOString()
              : String(redemptionRow.created_at),
        },
      };
    },

    async markVoucherExpired(client: PoolClient, voucherId: string): Promise<void> {
      await client.query(
        `UPDATE exchange_vouchers
         SET status = 'EXPIRED',
             updated_at = NOW()
         WHERE voucher_id = $1::uuid
           AND status = 'ACTIVE'`,
        [voucherId]
      );
    },

    async appendAuditLog(client, entry): Promise<void> {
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
