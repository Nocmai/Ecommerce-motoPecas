import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MIGRATION_FILES } from '../../app/db/migrate';

const root = path.resolve(process.cwd(), '..');

describe('repository build and migration configuration', () => {
  it('registers the Mercado Pago provider payment id migration', () => {
    expect(MIGRATION_FILES).toContain('us17_payment_provider_id.sql');
    expect(() =>
      readFileSync(path.join(root, 'backend', 'app', 'db', 'migrations', 'us17_payment_provider_id.sql'))
    ).not.toThrow();
  });

  it('creates visitor and account carts in a single migration', () => {
    expect(MIGRATION_FILES).toContain('create_visitor_carts.sql');
    const migration = readFileSync(
      path.join(root, 'backend', 'app', 'db', 'migrations', 'create_visitor_carts.sql'),
      'utf8'
    );
    expect(migration).toMatch(/account_id UUID REFERENCES auth_accounts\(id\) ON DELETE CASCADE/);
    expect(migration).toMatch(/visitor_carts_account_id_idx/);
    expect(MIGRATION_FILES).not.toContain('us18_account_carts.sql');
  });

  it('passes the public Mercado Pago key as a frontend Docker build argument', () => {
    const dockerfile = readFileSync(path.join(root, 'frontend', 'Dockerfile'), 'utf8');
    const compose = readFileSync(path.join(root, 'infra', 'docker', 'docker-compose.yml'), 'utf8');
    expect(dockerfile).toMatch(/ARG VITE_MP_PUBLIC_KEY/);
    expect(dockerfile).toMatch(/ENV VITE_MP_PUBLIC_KEY=\$VITE_MP_PUBLIC_KEY/);
    expect(compose).toMatch(/VITE_MP_PUBLIC_KEY: \$\{VITE_MP_PUBLIC_KEY:-\}/);
  });

  it('keeps the backend shipping token and origin postal code blank in the example', () => {
    const example = readFileSync(path.join(root, 'backend', '.env.example'), 'utf8');
    expect(example).toMatch(/^MELHOR_ENVIO_ACCESS_TOKEN=$/m);
    expect(example).toMatch(/^MELHOR_ENVIO_ORIGIN_POSTAL_CODE=$/m);
  });

  it('ignores environment files and build artifacts while retaining examples', () => {
    const ignore = readFileSync(path.join(root, '.gitignore'), 'utf8');
    expect(ignore).toMatch(/^\.env$/m);
    expect(ignore).toMatch(/^node_modules\/$/m);
    expect(ignore).toMatch(/^dist\/$/m);
    expect(ignore).toMatch(/^!\*\*\/\.env\.example$/m);
  });
});
