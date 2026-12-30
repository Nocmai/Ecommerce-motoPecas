# Cerrado MotoPeças

Plataforma full stack para vendas de peças e acessórios de moto, com catálogo,
controle de estoque, checkout, pagamentos, retirada, cancelamentos, devoluções
e operação administrativa.

## Visão geral

O projeto é organizado em dois aplicativos independentes:

- **Backend:** API REST desenvolvida com TypeScript, Express e PostgreSQL.
- **Frontend:** interface web desenvolvida com React e Vite.
- **Infraestrutura:** ambiente Docker opcional para execução dos serviços.

## Tecnologias

| Camada | Tecnologias |
|---|---|
| Backend | Node.js, TypeScript, Express, PostgreSQL |
| Frontend | React, TypeScript, Vite |
| Testes | Vitest |
| Ambiente local | Docker Compose |

## Pré-requisitos

- Node.js 20 ou superior
- npm
- PostgreSQL 16 ou superior, ou Docker Desktop

## Instalação local

### 1. Configure o backend

```powershell
Copy-Item backend/.env.example backend/.env
```

Ajuste a conexão com o banco e as demais configurações em `backend/.env`.

### 2. Instale as dependências

```powershell
npm.cmd --prefix backend ci
npm.cmd --prefix frontend ci
```

### 3. Prepare o banco de dados

```powershell
npm.cmd --prefix backend run db:migrate
npm.cmd --prefix backend run db:seed
```

### 4. Inicie os aplicativos

Em dois terminais separados:

```powershell
npm.cmd --prefix backend run dev
```

```powershell
npm.cmd --prefix frontend run dev
```

Por padrão, o frontend estará em `http://localhost:5173` e a API em
`http://localhost:3001`.

## Executar com Docker

```powershell
Copy-Item infra/docker/.env.example infra/docker/.env
docker compose --project-directory infra/docker up --build
```

Com a configuração padrão do ambiente Docker, o frontend estará disponível em
`http://localhost:8080`.

## Validação

Execute as verificações disponíveis antes de enviar alterações:

```powershell
npm.cmd --prefix backend run typecheck
npm.cmd --prefix backend test
npm.cmd --prefix frontend run typecheck
npm.cmd --prefix frontend run build
```

## Estrutura do repositório

```text
backend/             API, migrações e testes
frontend/            Interface web
infra/docker/        Configuração dos containers
```
