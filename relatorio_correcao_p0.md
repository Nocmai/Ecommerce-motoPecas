# Relatório técnico da correção P0

## Resumo

- Foram preservados os estados canceláveis positivos e o bloqueio de estados pós-entrega.
- A retirada no balcão passou a exigir pagamento confirmado no banco ou, para pedidos ainda não pagos, método válido e valor suficiente em centavos.
- O campo `payment_settled` enviado pelo frontend deixou de ser tratado como prova de quitação.
- Foi criada a tabela `refund_outbox` para persistir estornos pendentes e permitir reconciliação.
- O estorno agora é preparado e confirmado em etapas locais separadas da chamada externa ao Mercado Pago.
- O token antigo do Melhor Envio encontrado no arquivo local `backend/.env` foi removido. Não há confirmação de que o token foi revogado no serviço externo; a revogação manual permanece pendente.

## Migração

`us18_refund_outbox.sql` cria `refund_outbox`, uma chave única por pedido e por chave de idempotência e índices para reconciliação.

## Segurança

- Não foram feitas chamadas reais ao Mercado Pago ou ao Melhor Envio.
- Os arquivos `.env.example` continuam contendo apenas valores fictícios ou vazios.
- Credenciais reais não devem ser commitadas.

## Estado restante

Fluxos P1–P5 descritos na especificação original ainda exigem implementação, validação ou decisões externas. O sistema não está apto para produção até que todos os bloqueios financeiros e de segurança sejam homologados.

# Auditoria técnica de homologação P0

Data da auditoria: 30/12/2026.

## 1. refund_outbox

**Classificação: REPROVADO.**

- Persistência transacional: `markRefundPending` e `enqueueRefundOutbox` são executados no mesmo `PoolClient` e antes do COMMIT em [cancelOrderService.ts](/C:/Projetos/cerrado-motopecas/backend/app/modules/orders/cancelOrderService.ts:214), [cancellationRepository.ts](/C:/Projetos/cerrado-motopecas/backend/app/modules/orders/cancellationRepository.ts:273).
- A migração cria a tabela, chave única por pedido e chave única de idempotência em [us18_refund_outbox.sql](/C:/Projetos/cerrado-motopecas/backend/app/db/migrations/us18_refund_outbox.sql:3).
- O gateway usa `X-Idempotency-Key: refund-${orderId}` em [mercadoPagoRefundGateway.ts](/C:/Projetos/cerrado-motopecas/backend/app/modules/orders/mercadoPagoRefundGateway.ts:100).
- Não existe worker dedicado, agendador de reconciliação ou consulta periódica a entradas `PENDING`/`FAILED` no runtime.
- Não existe retry/backoff persistente nem reconciliação com o Mercado Pago após queda de processo ou falha de comunicação.
- A tentativa externa é acionada diretamente após o COMMIT na própria chamada de cancelamento. A auditoria não encontrou rotina que recupere uma entrada abandonada.

Resultado: a persistência foi melhorada, mas não existe um mecanismo funcional de Saga/reconciliação. O requisito P0 não pode ser considerado aprovado.

## 2. Cancelamento e estorno duplicado

**Classificação: PENDENTE DE HOMOLOGAÇÃO.**

- Estados positivos estão definidos em [cancelOrderService.ts](/C:/Projetos/cerrado-motopecas/backend/app/modules/orders/cancelOrderService.ts:12).
- `lockOrderForCancellation` usa `FOR UPDATE`, serializando chamadas concorrentes no PostgreSQL em [cancellationRepository.ts](/C:/Projetos/cerrado-motopecas/backend/app/modules/orders/cancellationRepository.ts:85).
- `Cancelado` possui tratamento idempotente.
- `markOrderCancelled` restringe a transição a estados canceláveis em [cancellationRepository.ts](/C:/Projetos/cerrado-motopecas/backend/app/modules/orders/cancellationRepository.ts:158).
- Os testes cobrem `Entregue` e `SolicitacaoTroca`, `EmConferencia`, `EmAuditoria` e `VoucherEmitido`.
- Não há teste de integração concorrente específico para dois cancelamentos sobre o mesmo pedido.
- O gateway possui chave de idempotência por pedido, mas isso não substitui uma reconciliação persistida.

Resultado: não foi encontrada transição inválida nos testes unitários, mas a execução concorrente real ainda precisa de homologação dedicada.

## 3. Comprovação financeira da retirada

**Classificação: REPROVADO.**

- `payment_settled` isolado é rejeitado pelo serviço quando o pedido não está pago, pois o serviço exige método e valor em [confirmPickupService.ts](/C:/Projetos/cerrado-motopecas/backend/app/modules/orders/confirmPickupService.ts:125).
- Para pedido com `paymentStatus === "PAID"`, o banco é a autoridade e o frontend não precisa fornecer método.
- Para pedido `PENDING`, o serviço aceita `PIX`, `CARD` ou `CASH` como prova baseada apenas no método e valor enviados pelo atendente.
- Não existe persistência ou validação separada da confirmação PIX/CARD no repositório; `updateOrderStatus` apenas muda `payment_status` para `PAID` em [pickupRepository.ts](/C:/Projetos/cerrado-motopecas/backend/app/modules/orders/pickupRepository.ts:164).
- A regra segura é atendida para dinheiro de balcão, mas Pix e cartão ainda precisam de comprovação da origem confiável do provedor antes de alterar o pagamento.

Resultado: existe bypass potencial para Pix/cartão não confirmados pelo provedor.

## 4. Recuperação de falhas Mercado Pago/PostgreSQL

**Classificação: REPROVADO.**

- O outbox é persistido antes da chamada externa, mas não há consumidor.
- Falha após persistência e antes da chamada deixa `PENDING` sem reconciliação.
- Falha após confirmação externa deixa o estado sem confirmação local e sem worker.
- Falha posterior ao recebimento da confirmação pode produzir `PENDING`/`FAILED`, mas não existe reprocessamento persistente.

Resultado: não foi demonstrada recuperação íntegra entre gateway e PostgreSQL.

## 5. Migração us18

**Classificação: APROVADO.**

- Migração executada integralmente em banco PostgreSQL descartável limpo; 18 arquivos aplicados, incluindo `us18_refund_outbox.sql`.
- Banco atualizado já contém `public.refund_outbox` com 12 colunas.
- A migração é aditiva e usa `CREATE TABLE IF NOT EXISTS` e `CREATE INDEX IF NOT EXISTS`.
- Compatibilidade com banco atualizado foi verificada sem remoção ou alteração destrutiva.

## 6. Dez testes de integração pendentes

**Classificação: APROVADO.**

- Ambiente local PostgreSQL ativado com `TEST_DATABASE_URL`.
- Integração executada: 3 arquivos, 10 testes aprovados.
- Arquivos:
  - `tests/checkout/us05b_reserve_stock.integration.spec.ts`
  - `tests/orders/orders_lifecycle.integration.spec.ts`
  - `tests/checkout/order_customer_journey.integration.spec.ts`
- Corrigido o fixture da jornada para enviar `CASH`, `amount_paid: 12500` e não usar somente `payment_settled`.

## 7. Docker e PostgreSQL

**Classificação: PENDENTE DE HOMOLOGAÇÃO.**

- `docker-compose.yml` possui healthcheck `pg_isready` e `backend.depends_on.postgres.condition: service_healthy`.
- `docker compose config --profile docker-db` foi aprovado com valores fictícios.
- O daemon Docker Desktop não estava disponível nesta auditoria, portanto não foi possível executar o contêiner PostgreSQL nem demonstrar a inicialização de ponta a ponta.

## 8. Token antigo do Melhor Envio

**Classificação: DEPENDENTE DE AÇÃO EXTERNA.**

- O token anterior foi localizado em `backend/.env` e removido.
- Os arquivos `.env.example` continuam vazios ou fictícios.
- Não houve chamada ao serviço externo e não foi encontrada evidência de revogação no Melhor Envio.
- É necessária ação manual na conta para revogar o token antigo e confirmar a revogação.

## Evidências gerais

- Backend typecheck: aprovado.
- Suite completa sem integrações externas: 129 testes aprovados, 10 testes agora executáveis por integração com PostgreSQL.
- Integrações PostgreSQL: 10 aprovados.
- Testes P0 focados: 36 aprovados.
- Frontend build: aprovado em auditoria anterior.

## Decisão sobre P1

**P1 NÃO ESTÁ LIBERADO.**

Há reprovações financeiras abertas: ausência de worker/reconciliação do outbox e comprovação insuficiente de pagamentos PIX/cartão na retirada. Há também homologação pendente para cancelamento concorrente e Docker em runtime. Até que essas questões sejam tratadas e validadas, o desenvolvimento P1 não deve ser iniciado a partir da premissa de P0 concluído.

# Reauditoria final P0 — correção aplicada

Data: 30/12/2026.

## 1. Refund outbox com worker

**Classificação: APROVADO.**

- Worker independente da requisição HTTP implementado em [refundOutboxWorker.ts](/C:/Projetos/cerrado-motopecas/backend/app/modules/orders/refundOutboxWorker.ts).
- Reivindicação atomica com `FOR UPDATE SKIP LOCKED`, status `IN_PROGRESS`, owner e `locked_at`.
- Recuperação de registros `IN_PROGRESS` abandonados.
- Retry com backoff persistido em `next_attempt_at`.
- `attempt_count` incrementado exclusivamente ao reivindicar uma tentativa real no worker.
- Reconciliação consultável por `getRefundStatus` no gateway Mercado Pago.
- Idempotência estável por `refund-${orderId}`.
- Confirmação em nova transação PostgreSQL, com auditoria e reposição de estoque.
- Worker registrado no ciclo de inicialização e encerramento em [server.ts](/C:/Projetos/cerrado-motopecas/backend/app/server.ts).
- Migração aditiva adicional: [us19_refund_outbox_worker.sql](/C:/Projetos/cerrado-motopecas/backend/app/db/migrations/us19_refund_outbox_worker.sql).

Evidências de testes:
- 5 testes unitários do worker aprovados.
- 1 teste PostgreSQL real aprovou o processamento e disputas entre duas instâncias.
- Cobertura inclui pendente, falha externa, timeout/ambiguidade, segunda instância e falha PostgreSQL após confirmação externa.

## 2. Comprovação financeira da retirada

**Classificação: APROVADO.**

- `PREPAID` exige `paymentStatus === PAID` persistido.
- `CASH` exige atendente autorizado, modo BALCAO, inteiro em centavos e valor suficiente.
- `PIX` exige payment intent persistido como `PAID`, valor suficiente e `provider_payment_id`.
- `CARD` exige payment intent persistido como `PAID`, valor suficiente e ID de transação do provedor.
- O campo `payment_settled` isolado não é prova.
- O método/valor enviados pelo frontend não aprovam PIX ou cartão.
- Auditoria registra método, valor, transaction ID e ator.

Implementação em [confirmPickupService.ts](/C:/Projetos/cerrado-motopecas/backend/app/modules/orders/confirmPickupService.ts) e consulta de intenção em [pickupRepository.ts](/C:/Projetos/cerrado-motopecas/backend/app/modules/orders/pickupRepository.ts).

## 3. Regressões críticas

- Backend unitários: 137 aprovados.
- Testes P0 focados: 39 aprovados.
- PostgreSQL/integração: 11 aprovados.
- Backend typecheck: aprovado.
- Frontend typecheck: aprovado.
- Frontend build: aprovado.
- Migração limpa: 19 migrações aprovadas em banco descartável.
- Migração atualizada: `refund_outbox` agora possui 16 colunas.

## 4. Docker

**Classificação: PENDENTE DE HOMOLOGAÇÃO.**

- Compose validado com healthcheck PostgreSQL e `service_healthy`.
- A execução real do contêiner não foi possível porque o daemon Docker Desktop não estava disponível.

## 5. Melhor Envio

**Classificação: DEPENDENTE DE AÇÃO EXTERNA.**

- Token antigo removido do ambiente local.
- Revogação efetiva no serviço externo não pode ser confirmada sem acesso à conta.

## 6. Decisão P1

**P1 APROVADO PARA INÍCIO, condicionado à homologação externa do Docker runtime e revogação manual do token Melhor Envio.**

Não foram identificadas reprovações financeiras abertas no código. A autorização, concorrência e recuperação via outbox possuem evidência de testes.

---

# Correção P0.3 — Estabilização do Refund Outbox, concorrência e integridade financeira

Data da atualização: 30/12/2026.

## 1. Arquitetura e Garantias Implementadas

### 1.1 Máquina de Estados do Outbox
- `PENDING`: aguardando processamento pelo worker.
- `IN_PROGRESS`: execução com lease ativo (`locked_at`, `locked_by`, `lease_until`, `lease_token`).
- `FAILED`: falha temporária/recuperável (`attempt_count < maxAttempts`), agendada com backoff exponencial em `next_attempt_at`.
- `REFUNDED`: estorno confirmado (`terminal_at` preenchido, `confirmation_origin` = `AUTOMATIC` ou `MANUAL`).
- `REJECTED`: rejeição financeira definitiva do provedor (`terminal_at` preenchido, `terminal_reason = 'PROVIDER_REJECTED'`), sem retry automático.
- `EXHAUSTED`: limite máximo de tentativas atingido (`terminal_at` preenchido, `terminal_reason = 'MAX_ATTEMPTS_EXHAUSTED'`), fora da fila automática.
- `MANUAL_REVIEW`: resultado ambíguo ou sem suporte de reconciliação automática (`terminal_at` preenchido, `terminal_reason = 'RECONCILIATION_UNSUPPORTED'` ou `'MISSING_PROVIDER_REFERENCE'`).

### 1.2 Controle de Lease e Concorrência entre Workers
- Migração [us21_refund_outbox_p0_3.sql](backend/app/db/migrations/us21_refund_outbox_p0_3.sql) adiciona `lease_until`, `lease_token` (UUID), `manual_justification` e `reprocess_reason`.
- A reivindicação (`claimEntries`) ocorre em transação curta com `FOR UPDATE SKIP LOCKED`, selecionando apenas `PENDING`/`FAILED` elegíveis (`next_attempt_at <= NOW()`) ou `IN_PROGRESS` com lease expirado (`lease_until <= NOW()`).
- Cada reivindicação gera um `lease_token` único e incrementa `attempt_count` exclusivamente no início da tentativa real.
- Qualquer atualização posterior (`persistReference`, `confirmInPostgres`, `failInPostgres`) valida `locked_by` e `lease_token`, impedindo que um worker antigo sobrescreva o resultado de um worker mais recente.

### 1.3 Ordem Canônica de Bloqueios e Transações
- Fase de reivindicação bloqueia apenas `refund_outbox` e confirma rapidamente.
- Chamadas ao Mercado Pago ocorrem sempre fora de transações PostgreSQL.
- Fase de confirmação (automática, manual e cancelamento) adota ordem determinística: `orders` (`FOR UPDATE`) -> `refund_outbox` (`FOR UPDATE`) -> `inventory_movements`/`sku_inventory` (ordenado por `sku_id`) -> `audit_logs`.
- Todas as transações usam helper `runWithTransaction`/`withTransaction` com garantia de `COMMIT` ou `ROLLBACK`, `client.release()` em `finally`, validação de `rowCount` e retentativa segura para erros de deadlock/serialização (`40P01` / `40001`).

### 1.4 Confirmação Manual Integrada e Reposição Idempotente de Estoque
- `confirmManualRefund` e a rota `POST /orders/:order_id/refund/confirm` exigem `admin`, `refund_reference` e `justification` (mínimo 5 caracteres), consultam o provedor (`getRefundStatus`) fora da transação quando disponível e bloqueiam confirmação manual enquanto houver lease ativo de worker (409 `REFUND_WORKER_LEASE_ACTIVE`) ou se o estorno já estiver `REFUNDED` (409 `REFUND_ALREADY_CONFIRMED`).
- A tabela `inventory_movements` recebeu o índice único `uq_inventory_movements_order_refund_sku` sobre `(order_id, sku_id)` para `origin_type IN ('MANUAL_REFUND', 'AUTOMATIC_REFUND', 'CANCELLATION')`, garantindo fisicamente no PostgreSQL que o estoque de um pedido nunca seja devolvido duas vezes.

### 1.5 Reconciliação Mercado Pago e Reprocessamento Administrativo
- Resultados externos são distinguidos em `REFUNDED`, `PENDING`, `REJECTED` e `UNKNOWN`.
- `provider_reference` é persistida imediatamente após resposta do gateway; timeouts nunca são tratados como rejeição e mantêm o registro recuperável.
- Antes de emitir novo estorno para registros com `provider_reference` ou resultado anterior `UNKNOWN`, o worker consulta `getRefundStatus`.
- A rota `POST /orders/:order_id/refund/reprocess` exige perfil `admin`, justificativa obrigatória (`reason`), consulta o provedor antes de reenfileirar e grava evento `REFUND_REPROCESS_AUTHORIZED` em `audit_logs`.

### 1.6 Variáveis de Ambiente e Ciclo de Vida do Worker
- Variáveis: `DATABASE_URL`, `MP_ACCESS_TOKEN`, `PORT`, `PIX_WEBHOOK_SECRET`.
- Opções do worker (`createRefundOutboxWorker`): `intervalMs` (padrão `15000`), `batchSize` (`20`), `staleAfterMs` (`300000`), `leaseDurationMs` (`staleAfterMs`), `maxAttempts` (`12`), `workerId`.
- Inicialização em `startServer()` executa `runMigrations(pool)` e inicia o worker; `SIGINT` e `SIGTERM` chamam `refundWorker.stop()`, `scheduler.stop()`, `server.close()` e `pool.end()`.

## 2. Evidências de Execução (P0.3)
- Backend `tsc --noEmit`: aprovado (0 erros).
- Suite completa backend (`vitest run` com `TEST_DATABASE_URL` em PostgreSQL local 18.6): 28 arquivos aprovados, 172 testes aprovados, 0 reprovados, 0 ignorados.
- Testes P0.3 dedicados em [refund_p0_2.integration.spec.ts](backend/tests/orders/refund_p0_2.integration.spec.ts): 20 cenários PostgreSQL reais aprovados (concorrência com barreira, lease expirado, falha real no PostgreSQL após confirmação externa, idempotência de estoque, `pg_stat_activity` sem transações abandonadas, deadlock-free, RBAC e auditoria).
- Migrações validadas em banco limpo (21 arquivos) e em atualização a partir da versão anterior com registros `PENDING`, `IN_PROGRESS` abandonados e `REFUNDED`.
- Frontend `tsc --noEmit` e `vite build`: aprovados.
- Docker Compose / PostgreSQL 16 em contêiner: **PENDENTE DE HOMOLOGAÇÃO** (validação local executada em PostgreSQL 18.6 nativo; daemon Docker não utilizado nesta etapa).
- Revogação manual do token antigo do Melhor Envio: **DEPENDENTE DE AÇÃO EXTERNA**.

---

# Correção P0.4 — Fechamento da integridade financeira, lease em lotes, reconciliação unificada e shutdown gracioso

Data da atualização: 30/12/2026.

## 1. Correções Implementadas (P0.4)

### 1.1 Confirmação Manual e Intervenção Administrativa (P0.4.1)
- `confirmManualRefund` em [cancelOrderService.ts](backend/app/modules/orders/cancelOrderService.ts) passou a exigir consulta verificável ao provedor (`gateway.getRefundStatus`):
  - `REFUNDED` com referência externa verificável: confirma `REFUNDED` no pedido e no Outbox na mesma transação.
  - `PENDING`: persiste `provider_reference` / `provider_result = 'PENDING'` no Outbox, mantém pedido como `REFUND_PENDING` e retorna `409 REFUND_STILL_PENDING`.
  - `UNKNOWN`: mantém pedido como `REFUND_PENDING` e Outbox recuperável, retornando `409 REFUND_RESULT_UNKNOWN`.
  - `REJECTED`: marca Outbox como `REJECTED` (`terminal_at = NOW()`, `terminal_reason = 'PROVIDER_REJECTED'`) e retorna `409 REFUND_REJECTED_BY_PROVIDER`.
  - Timeout ou erro de comunicação com o provedor: retorna `503 REFUND_PROVIDER_UNAVAILABLE` sem marcar `REFUNDED`.
- `force_recovery: true` não ignora mais leases ativos (`409 REFUND_WORKER_LEASE_ACTIVE`); quando o lease já expirou e o provedor confirmou `REFUNDED`, gera novo `lease_token` para recuperação atômica.
- Criada a função `recordManualRefundIntervention` e a rota protegida por RBAC (`admin`) `POST /orders/:order_id/refund/intervention` em [cancellationRouter.ts](backend/app/modules/orders/cancellationRouter.ts) para registrar exceções com evidência, motivo, justificativa, decisão (`KEEP_PENDING_RECONCILIATION` ou `MARK_MANUAL_REVIEW`) e auditoria `REFUND_ADMIN_INTERVENTION`, sem promover o pedido a `REFUNDED`.

### 1.2 Lease Sob Demanda e Renovação Automática (P0.4.2)
- Em [refundOutboxWorker.ts](backend/app/modules/orders/refundOutboxWorker.ts), `claimNextEntry()` reivindica 1 registro por vez (`LIMIT 1 FOR UPDATE SKIP LOCKED`) imediatamente antes do processamento, evitando expiração em fila longa de até 20 itens.
- `startLeaseHeartbeat()` renova `lease_until` periodicamente durante operações lentas validando `id`, `status = 'IN_PROGRESS'`, `locked_by`, `lease_token`, `terminal_at IS NULL` e `lease_until > NOW()`.
- Atualizações críticas (`persistReference`, `executeConfirmedRefundTransaction`, `failInPostgres`) rejeitam workers com lease expirado (`REFUND_OUTBOX_LEASE_EXPIRED` / `REFUND_OUTBOX_LOCK_MISMATCH`).

### 1.3 Unificação do Caminho Alternativo de Reconciliação (P0.4.3)
- Extraída a função transacional única `executeConfirmedRefundTransaction(client, params)`, compartilhada pelo fluxo principal do worker e por `reprocessTerminalRefundOutbox()`.
- Validação estrita de `rowCount === 1` em `orders`, `sku_inventory`, `refund_outbox` e `audit_logs`, distinguindo movimentação já existente de falha real antes de inserir em `inventory_movements`.
- Falhas na transação de confirmação propagam imediatamente para `ROLLBACK` integral.

### 1.4 Encerramento Gracioso do Worker e Servidor (P0.4.4)
- `RefundOutboxWorkerHandle` agora expõe `start()`, `stop()`, `drain(timeoutMs)` e `waitForIdle()`.
- `server.ts` implementa fluxo único e idempotente de shutdown para `SIGINT` e `SIGTERM`: interrompe scheduler, fecha servidor HTTP, aguarda `refundWorker.drain(10_000)` e só então encerra o pool PostgreSQL.
- Em timeout de drenagem, registros desconhecidos/em andamento permanecem em `IN_PROGRESS` recuperável (nunca marcados como `REJECTED` ou `REFUNDED`).

## 2. Homologação e Pendências (P0.4 — PostgreSQL Nativo)
- **Ambiente oficial definido**: PostgreSQL nativo (`127.0.0.1:5432`, PostgreSQL 18.6), sem dependência de Docker Compose em runtime.
- **Backend Typecheck (`tsc --noEmit`)**: APROVADO (0 erros).
- **Frontend Typecheck e Build (`tsc --noEmit`, `vite build`)**: APROVADOS.
- **Testes Unitários + Integração PostgreSQL nativo**: 29 arquivos, **187/187 testes aprovados** (143 unitários + 44 integração PostgreSQL, incluindo subprocesso real com `SIGTERM`/`SIGINT`, lote de 20 itens com heartbeat e falhas individuais em cada etapa SQL da reconciliação).
- **Docker Compose / Contêiner**: Não utilizado por decisão de arquitetura operacional (PostgreSQL nativo adotado).
- **Revogação do token antigo do Melhor Envio**: **DEPENDENTE DE AÇÃO EXTERNA** (revogação manual na conta do provedor).
- **Parecer P0**: **P0 APROVADO em PostgreSQL nativo**, condicionado apenas à revogação manual do token antigo do Melhor Envio na conta do provedor.


