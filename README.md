# Cerrado MotoPeças

Aplicação full stack para catálogo, estoque, checkout, pagamentos, retirada,
cancelamentos, devoluções e área administrativa da Cerrado MotoPeças.

## Estrutura

- `backend/`: API TypeScript/Express e migrações PostgreSQL.
- `frontend/`: aplicação React/Vite.
- `infra/docker/`: ambiente Docker Compose.
- `docs/`: documentação e relatórios de homologação.

## Pré-requisitos

- Node.js 20+
- PostgreSQL 16+ ou Docker
- npm

## Desenvolvimento local

1. Configure o backend:

   ```powershell
   Copy-Item backend/.env.example backend/.env
   ```

2. Instale as dependências:

   ```powershell
   npm.cmd --prefix backend ci
   npm.cmd --prefix frontend ci
   ```

3. Execute as migrações e o seed:

   ```powershell
   npm.cmd --prefix backend run db:migrate
   npm.cmd --prefix backend run db:seed
   ```

4. Inicie os serviços em terminais separados:

   ```powershell
   npm.cmd --prefix backend run dev
   npm.cmd --prefix frontend run dev
   ```

## Docker

```powershell
Copy-Item infra/docker/.env.example infra/docker/.env
docker compose --project-directory infra/docker up --build
```

O frontend fica disponível em `http://localhost:8080` e o backend em
`http://localhost:3001`.

## Testes e validações

```powershell
npm.cmd --prefix backend run typecheck
npm.cmd --prefix backend test
npm.cmd --prefix frontend run typecheck
npm.cmd --prefix frontend run build
```

## Segurança

Nunca versione arquivos `.env`, tokens, senhas ou certificados. Use somente os
arquivos `.env.example` como referência e configure os segredos no ambiente local
ou no provedor de CI/CD. Se algum segredo já foi compartilhado no ambiente local,
rotacione-o antes de publicar o repositório.
