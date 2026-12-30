import type { Pool } from 'pg';
import { createPostgresAuthRepository } from '../modules/auth/repository.js';
import { hashPassword } from '../modules/auth/service.js';

export const LOCAL_ADMIN_EMAIL = 'admin@teste.com';
export const LOCAL_ADMIN_PASSWORD = 'Admin@123456';
export const LOCAL_ATTENDANT_EMAIL = 'atendente@teste.com';
export const LOCAL_ATTENDANT_PASSWORD = 'Atendente@123456';

/**
 * Popula dados iniciais idempotentes no PostgreSQL para testar Catálogo, Checkout,
 * Balcão (US06b), Expiração (US07), Cancelamento (US08), Devolução (US09) e Inspeção (US10).
 */
export async function seedDatabase(pool: Pool): Promise<void> {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('O seed de dados de demonstração não pode ser executado em produção.');
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Catálogo / Estoque (SKUs compatíveis com Honda CG 160 / 2024 e item universal)
    // SKUs existentes são preservados para que reexecutar o seed não altere dados operacionais.
    await client.query(
      `INSERT INTO sku_inventory (
         sku_id, sku_code, quantity, version, name, price_cents,
         vehicle_brand, vehicle_model, vehicle_year, is_universal, warehouse_location,
         description, category, image_url, size, color,
         shipping_width_cm, shipping_height_cm, shipping_length_cm,
         shipping_weight_kg, shipping_insurance_cents
       )
       VALUES
         (104, 'VAZ-CG160-24', 12, 1, 'Kit Relação Vaz Aço 1045 + Corrente O-Ring', 18990, 'Honda', 'CG 160', 2024, FALSE, 'A2 - P04',
          'Kit de transmissão em aço 1045 com corrente reforçada para uso urbano.', 'Transmissão', 'https://placehold.co/640x480?text=Kit+Relacao', NULL, NULL, 28, 8, 18, 2.4, 18990),
         (105, 'COB-N914C', 3, 1, 'Pastilha de Freio Dianteira Cobreq Cerâmica', 6450, 'Honda', 'CG 160', 2024, FALSE, 'B1 - P12',
          'Pastilha dianteira de composto cerâmico para frenagem progressiva.', 'Freios', 'https://placehold.co/640x480?text=Pastilha+Freio', NULL, NULL, 14, 4, 10, 0.35, 6450),
         (201, 'LS2-FF358-58', 7, 1, 'Capacete LS2 FF358 Classic Preto Fosco Tam. 58', 54900, NULL, NULL, NULL, TRUE, 'C4 - P01',
          'Capacete integral para motociclista, tamanho 58, acabamento preto fosco.', 'Capacetes', 'https://placehold.co/640x480?text=Capacete+LS2', '58', 'Preto fosco', 38, 30, 28, 1.45, 54900),
         (301, 'COR-CG160-24', 8, 1, 'Coroa e Pinhão CG 160 Aço 1045', 13990, 'Honda', 'CG 160', 2024, FALSE, 'A2 - P05',
          'Conjunto de coroa e pinhão em aço 1045 para reposição da transmissão.', 'Transmissão', 'https://placehold.co/640x480?text=Coroa+Pinhao', NULL, NULL, 22, 4, 22, 1.2, 13990),
         (302, 'OLEO-10W30-1L', 20, 1, 'Óleo de Motor 10W-30 Semissintético 1L', 4290, NULL, NULL, NULL, TRUE, 'D1 - P03',
          'Lubrificante semissintético para motores 4 tempos de motocicletas.', 'Lubrificantes', 'https://placehold.co/640x480?text=Oleo+Motor', NULL, NULL, 12, 8, 6, 0.95, 4290),
         (303, 'LUV-URBANO-M', 5, 1, 'Luva para Motociclista Urbana Tam. M', 8990, NULL, NULL, NULL, TRUE, 'C2 - P09',
          'Luva têxtil para uso urbano com palma reforçada e ajuste em velcro.', 'Vestuário e proteção', 'https://placehold.co/640x480?text=Luva+Moto', 'M', 'Preto', 28, 5, 14, 0.25, 8990),
         (304, 'CAPA-CHUVA-G', 4, 1, 'Capa de Chuva para Motociclista Tam. G', 11990, NULL, NULL, NULL, TRUE, 'C2 - P10',
          'Conjunto impermeável para deslocamentos de motocicleta em dias chuvosos.', 'Vestuário e proteção', 'https://placehold.co/640x480?text=Capa+Chuva', 'G', 'Preto', 35, 8, 25, 0.8, 11990)
       ON CONFLICT (sku_id) DO NOTHING`
    );

    await client.query(
      `INSERT INTO sku_vehicle_compatibility (
         sku_id, vehicle_brand, vehicle_model, vehicle_year
       )
       VALUES
         (104, 'Honda', 'CG 160', 2024),
         (105, 'Honda', 'CG 160', 2024),
         (301, 'Honda', 'CG 160', 2024)
       ON CONFLICT DO NOTHING`
    );
    await client.query(
      `SELECT setval(
         'catalog_sku_id_seq',
         GREATEST(COALESCE((SELECT MAX(sku_id) FROM sku_inventory), 0), 1),
         TRUE
       )`
    );

    const consentTs = '2026-12-20T14:00:00.000Z';
    const deliveredAt = '2026-12-20T14:22:00.000Z';
    const recentDeliveredAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    const expiredCreatedAt = new Date(Date.now() - 45 * 60 * 1000).toISOString();

    // Pedidos de referência para US06b (Balcão), US07 (Expiração), US08 (Cancelamento), US09/US10 (Pós-Venda)
    await client.query(
      `INSERT INTO orders (
         order_id, customer_ref, user_id, channel, status, fulfillment_mode,
         total_cents, cpf_validated, consent_version, consent_timestamp, delivered_at, created_at
       )
       VALUES
         ('00000000-0000-4000-8000-000000000091', 'Rafael Mendes', 'cli-rafael', 'ACCOUNT', 'PendenteRetirada', 'BALCAO', 80340, TRUE, 'LGPD-v2.4', $1::timestamptz, NULL, NOW()),
         ('00000000-0000-4000-8000-000000000088', 'Marcos Vinícius', 'cli-marcos', 'ACCOUNT', 'PendenteRetirada', 'BALCAO', 18990, TRUE, 'LGPD-v2.4', $1::timestamptz, NULL, NOW()),
         ('00000000-0000-4000-8000-000000000084', 'Fernanda Costa', 'cli-fernanda', 'ACCOUNT', 'PendenteRetirada', 'MOTOBOY', 6450, TRUE, 'LGPD-v2.4', $1::timestamptz, NULL, NOW()),
         ('66666666-6666-4666-8666-666666666666', 'Rafael Mendes', 'cli-rafael', 'ACCOUNT', 'SolicitacaoTroca', 'FRETE_NACIONAL', 18990, TRUE, 'LGPD-v2.4', $1::timestamptz, $2::timestamptz, $1::timestamptz),
         ('77777777-7777-4777-8777-777777777777', 'Lucas Oliveira', 'cli-1', 'ACCOUNT', 'Entregue', 'FRETE_NACIONAL', 18990, TRUE, 'LGPD-v2.4', $1::timestamptz, $3::timestamptz, $3::timestamptz),
         ('88888888-8888-4888-8888-888888888888', 'Ana Paula', 'cli-1', 'ACCOUNT', 'PagamentoAprovado', 'FRETE_NACIONAL', 6450, TRUE, 'LGPD-v2.4', $1::timestamptz, NULL, NOW()),
         ('99999999-9999-4999-8999-999999999999', 'Pedro Henrique', 'cli-pedro', 'GUEST', 'PendentePix', 'FRETE_NACIONAL', 18990, TRUE, 'LGPD-v2.4', $1::timestamptz, NULL, $4::timestamptz)
       ON CONFLICT (order_id) DO NOTHING`,
      [consentTs, deliveredAt, recentDeliveredAt, expiredCreatedAt]
    );

    await client.query(
      `INSERT INTO order_items (order_id, sku_id, quantity)
       VALUES
         ('00000000-0000-4000-8000-000000000091', 104, 1),
         ('00000000-0000-4000-8000-000000000091', 105, 1),
         ('00000000-0000-4000-8000-000000000091', 201, 1),
         ('00000000-0000-4000-8000-000000000088', 104, 1),
         ('00000000-0000-4000-8000-000000000084', 105, 1),
         ('66666666-6666-4666-8666-666666666666', 104, 1),
         ('77777777-7777-4777-8777-777777777777', 104, 1),
         ('88888888-8888-4888-8888-888888888888', 105, 1),
         ('99999999-9999-4999-8999-999999999999', 104, 1)
       ON CONFLICT (order_id, sku_id) DO NOTHING`
    );

    // Solicitação de devolução pronta para inspeção física na US10
    await client.query(
      `INSERT INTO return_requests (
         return_id, order_id, request_type, status, reason,
         tracking_code, window_days_limit, deadline_at, actor_id, actor_role
       )
       VALUES (
         '55555555-5555-4555-8555-555555555555',
         '66666666-6666-4666-8666-666666666666',
         'DEVOLUCAO',
         'SolicitacaoTroca',
         'Incompatibilidade no pinhão',
         'BR948271630GO',
         7,
         '2026-12-27T14:22:00.000Z'::timestamptz,
         'cli-rafael',
         'cliente'
       )
       ON CONFLICT (return_id) DO NOTHING`
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }

  if (process.env.NODE_ENV !== 'production') {
    // Provisiona o admin de demonstração apenas fora de produção; a criação preserva qualquer admin existente.
    const authRepository = createPostgresAuthRepository(pool);
    const adminPasswordHash = await hashPassword(LOCAL_ADMIN_PASSWORD);
    const adminCreated = await authRepository.createInitialAdmin(
      LOCAL_ADMIN_EMAIL,
      'Administrador de Teste',
      adminPasswordHash
    );
    const attendantPasswordHash = await hashPassword(LOCAL_ATTENDANT_PASSWORD);
    const attendantCreated = await authRepository.createInitialAttendant(
      LOCAL_ATTENDANT_EMAIL,
      'Atendente',
      attendantPasswordHash
    );
    console.info(
      JSON.stringify({
        event: 'LOCAL_TEST_ACCOUNTS_SEEDED',
        admin: adminCreated ? 'created' : 'already_exists',
        attendant: attendantCreated ? 'created' : 'already_exists',
      })
    );
  }
}
