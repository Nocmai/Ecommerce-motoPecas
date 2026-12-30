#!/bin/sh
set -eu

attempt=1
while [ "$attempt" -le 15 ]; do
  if npm run db:migrate; then
    exec npm run start
  fi
  echo "Migração indisponível. Tentativa ${attempt}/15 em 2 segundos."
  attempt=$((attempt + 1))
  sleep 2
done

echo "Migrações não concluídas após 30 segundos."
exit 1
