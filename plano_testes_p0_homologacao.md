# Plano de Testes P0 — Homologação Final (P0.4)

## Pré-condições

- Banco PostgreSQL configurado em `TEST_DATABASE_URL`.
- Migrações aplicadas com `npm run db:migrate` (incluindo `us21_refund_outbox_p0_3.sql`).
- Mercado Pago substituído por gateway simulado nos testes automatizados; nenhum estorno real é enviado.

## Comandos de Validação

```powershell
cd backend
npm.cmd run typecheck
$env:TEST_DATABASE_URL="postgresql://postgres:123456@127.0.0.1:5432/cerrado_motopecas"
npm.cmd test
```

```powershell
cd frontend
npm.cmd run typecheck
npm.cmd run build
```

## Cenários Obrigatórios Cobertos (P0.3 + P0.4)

1. Confirmação manual: aprovação apenas com provedor `REFUNDED` e referência verificável; rejeição para `PENDING`, `UNKNOWN`, `REJECTED`, timeout, erro de rede, lease ativo e `force_recovery` sobre lease ativo.
2. Intervenção administrativa excepcional (`POST /orders/:order_id/refund/intervention`) com RBAC, evidência, justificativa e auditoria sem marcar `REFUNDED`.
3. Lote com 20 registros, reivindicação sob demanda, renovação automática de lease via heartbeat e proteção contra worker antigo.
4. Caminho alternativo de reconciliação unificado (`executeConfirmedRefundTransaction`): rollback integral em falhas individuais no `UPDATE orders`, `INSERT inventory_movements`, `UPDATE sku_inventory`, `UPDATE refund_outbox`, `COMMIT` e SKU inexistente.
5. Encerramento gracioso em subprocesso real: `SIGTERM` ocioso, `SIGINT`/`SIGTERM` durante operação externa, shutdown duplicado, timeout de shutdown mantendo registro recuperável e recuperação após reinício.
6. Concorrência com barreira de sincronização, idempotência de estoque (`uq_inventory_movements_order_refund_sku`), verificação `pg_stat_activity` e ausência de deadlock.

## Ambiente Oficial de Homologação

- **PostgreSQL nativo** (`127.0.0.1:5432`, sem exigência de Docker Compose).
- Docker Compose mantido no repositório apenas como configuração opcional.

## Pendências Externas

- Revogação manual do token antigo do Melhor Envio na conta do provedor (`DEPENDENTE DE AÇÃO EXTERNA`).
