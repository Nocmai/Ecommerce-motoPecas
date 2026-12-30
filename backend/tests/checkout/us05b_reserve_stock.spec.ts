/** Testes unitários da reserva de estoque, controle de versão e conflitos concorrentes. */
import { describe, expect, it, vi } from 'vitest';
import { Pool, PoolClient } from 'pg';
import { CheckoutStockRepository } from '../../app/modules/checkout/repository';
import {
  CheckoutStockService,
  OrderReservationConflictError,
  OutOfStockConflictError,
} from '../../app/modules/checkout/service';

function createMockPool() {
  const client = {
    query: vi.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
    release: vi.fn(),
  } as unknown as PoolClient;

  const pool = {
    connect: vi.fn().mockResolvedValue(client),
  } as unknown as Pool;

  return { pool, client };
}

describe('US05b — Testes Unitários (CT10 e CT11)', () => {
  it('CT10: reserva normaliza o pedido existente e decrementa quantity com version otimista', async () => {
    const { pool } = createMockPool();
    const repo = new CheckoutStockRepository();

    vi.spyOn(repo, 'findSkusForReservation').mockResolvedValue([
      { skuId: 104, skuCode: 'MAN-CG160', quantity: 5, version: 3 },
    ]);
    const decrementSpy = vi
      .spyOn(repo, 'decrementWithOptimisticLock')
      .mockResolvedValue({ newQuantity: 4, newVersion: 4 });
    const attachOrderSpy = vi.spyOn(repo, 'attachReservedItemsToOrder').mockResolvedValue(true);
    const auditSpy = vi.spyOn(repo, 'appendAuditLog').mockResolvedValue();

    const service = new CheckoutStockService(pool, repo, vi.fn());
    const result = await service.reserveStock({
      requestId: 'req-ct10',
      actorId: 'user-42',
      actorRole: 'cliente',
      channel: 'ACCOUNT',
      orderId: '33333333-3333-4333-8333-333333333333',
      items: [{ skuId: 104, quantity: 1 }],
    });

    expect(decrementSpy).toHaveBeenCalledWith(expect.anything(), {
      skuId: 104,
      expectedVersion: 3,
      requestedQty: 1,
    });
    expect(attachOrderSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        orderId: '33333333-3333-4333-8333-333333333333',
        customerRef: 'user-42',
        channel: 'ACCOUNT',
      })
    );
    expect(auditSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ eventType: 'STOCK_SOFT_LOCK_RESERVED' })
    );
    expect(result.status).toBe('AguardandoPagamento');
    expect(result.reservations[0]).toEqual({
      skuId: 104,
      reservedQuantity: 1,
      remainingQuantity: 4,
      version: 4,
    });
  });

  it('CT11: conflito de version nas 3 tentativas retorna 409 OUT_OF_STOCK e registra auditoria', async () => {
    const { pool } = createMockPool();
    const repo = new CheckoutStockRepository();

    vi.spyOn(repo, 'findSkusForReservation').mockResolvedValue([
      { skuId: 104, skuCode: 'MAN-CG160', quantity: 1, version: 9 },
    ]);
    const decrementSpy = vi.spyOn(repo, 'decrementWithOptimisticLock').mockResolvedValue(null);
    const auditSpy = vi.spyOn(repo, 'appendAuditLog').mockResolvedValue();

    const service = new CheckoutStockService(pool, repo, vi.fn());

    await expect(
      service.reserveStock({
        requestId: 'req-ct11',
        actorId: 'guest-99',
        actorRole: 'visitante',
        channel: 'GUEST',
        orderId: '44444444-4444-4444-8444-444444444444',
        items: [{ skuId: 104, quantity: 1 }],
      })
    ).rejects.toMatchObject<Partial<OutOfStockConflictError>>({
      code: 'OUT_OF_STOCK',
      statusCode: 409,
      attempts: 3,
    });

    expect(decrementSpy).toHaveBeenCalledTimes(3);
    expect(auditSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ eventType: 'STOCK_RESERVATION_CONFLICT' })
    );
  });

  it('Normalização: soma quantidades duplicadas do mesmo SKU antes de reservar', async () => {
    const { pool } = createMockPool();
    const repo = new CheckoutStockRepository();

    vi.spyOn(repo, 'findSkusForReservation').mockResolvedValue([
      { skuId: 104, skuCode: 'MAN-CG160', quantity: 5, version: 1 },
    ]);
    const decrementSpy = vi
      .spyOn(repo, 'decrementWithOptimisticLock')
      .mockResolvedValue({ newQuantity: 2, newVersion: 2 });
    vi.spyOn(repo, 'attachReservedItemsToOrder').mockResolvedValue(true);
    vi.spyOn(repo, 'appendAuditLog').mockResolvedValue();

    const service = new CheckoutStockService(pool, repo, vi.fn());
    const result = await service.reserveStock({
      requestId: 'req-merge',
      actorId: 'user-42',
      actorRole: 'cliente',
      channel: 'ACCOUNT',
      orderId: '33333333-3333-4333-8333-333333333333',
      items: [
        { skuId: 104, quantity: 1 },
        { skuId: 104, quantity: 2 },
      ],
    });

    expect(decrementSpy).toHaveBeenCalledTimes(1);
    expect(decrementSpy).toHaveBeenCalledWith(expect.anything(), {
      skuId: 104,
      expectedVersion: 1,
      requestedQty: 3,
    });
    expect(result.reservations[0].reservedQuantity).toBe(3);
  });

  it('associa o estoque reservado ao pedido de checkout existente', async () => {
    const { pool } = createMockPool();
    const repo = new CheckoutStockRepository();
    vi.spyOn(repo, 'findSkusForReservation').mockResolvedValue([
      { skuId: 104, skuCode: 'MAN-CG160', quantity: 5, version: 3 },
    ]);
    vi.spyOn(repo, 'decrementWithOptimisticLock').mockResolvedValue({
      newQuantity: 4,
      newVersion: 4,
    });
    const attachSpy = vi.spyOn(repo, 'attachReservedItemsToOrder').mockResolvedValue(true);
    vi.spyOn(repo, 'appendAuditLog').mockResolvedValue();

    const result = await new CheckoutStockService(pool, repo, vi.fn()).reserveStock({
      requestId: 'req-existing-order',
      actorId: 'user-42',
      actorRole: 'cliente',
      channel: 'ACCOUNT',
      orderId: '33333333-3333-4333-8333-333333333333',
      items: [{ skuId: 104, quantity: 1 }],
    });

    expect(result.orderId).toBe('33333333-3333-4333-8333-333333333333');
    expect(attachSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ orderId: result.orderId, customerRef: 'user-42' })
    );
    expect(attachSpy).toHaveBeenCalledOnce();
  });

  it('reverte a alteração de estoque se o pedido não existe ou não pertence ao cliente', async () => {
    const { pool, client } = createMockPool();
    const repo = new CheckoutStockRepository();
    vi.spyOn(repo, 'findSkusForReservation').mockResolvedValue([
      { skuId: 104, skuCode: 'MAN-CG160', quantity: 5, version: 3 },
    ]);
    vi.spyOn(repo, 'decrementWithOptimisticLock').mockResolvedValue({
      newQuantity: 4,
      newVersion: 4,
    });
    const attachSpy = vi.spyOn(repo, 'attachReservedItemsToOrder').mockResolvedValue(false);

    await expect(
      new CheckoutStockService(pool, repo, vi.fn()).reserveStock({
        requestId: 'req-ineligible-order',
        actorId: 'user-42',
        actorRole: 'cliente',
        channel: 'ACCOUNT',
        orderId: '33333333-3333-4333-8333-333333333333',
        items: [{ skuId: 104, quantity: 1 }],
      })
    ).rejects.toBeInstanceOf(OrderReservationConflictError);

    expect(attachSpy).toHaveBeenCalledOnce();
    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(client.query).not.toHaveBeenCalledWith('COMMIT');
  });
});
