# Backend local

## Banco e dados de teste

Execute as migrações antes do seed:

```powershell
npm.cmd run db:migrate
npm.cmd run db:seed
```

O seed pode ser repetido: insere os SKUs de demonstração que ainda não existem e
preserva integralmente os produtos existentes, inclusive saldo e preço. Também
cria o administrador somente se ainda não houver um admin e não redefine senhas.
Em `NODE_ENV=production`, o seed é bloqueado e retorna erro.

Credenciais para uma base local recém-criada:

- E-mail: `admin@teste.com`
- Senha: `Admin@123456`

Essa senha é exclusiva para desenvolvimento/testes locais. Troque-a antes de
qualquer uso compartilhado; nunca use essas credenciais em produção. Se a base
já possuir outro administrador, o seed preserva essa conta. O provisionamento
controlado fora de testes continua disponível por `npm.cmd run auth:bootstrap-admin`
com `AUTH_ADMIN_BOOTSTRAP=1`, `AUTH_ADMIN_EMAIL` e `AUTH_ADMIN_PASSWORD`.

O seed inclui itens de demonstração com categoria, descrição, saldo, atributos
de envio e imagens placeholder (`placehold.co`).
