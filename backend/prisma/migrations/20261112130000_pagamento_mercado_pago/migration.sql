-- Pagamento online do pedido pelo Mercado Pago (conta da loja conectada por OAuth).
-- A conexao fica na tabela configuracoes (chave mp_conexao), sem coluna nova.
ALTER TABLE "pedidos" ADD COLUMN "pagamentoStatus" TEXT NOT NULL DEFAULT 'nao_exigido';
ALTER TABLE "pedidos" ADD COLUMN "pagamentoPreferenciaId" TEXT;
ALTER TABLE "pedidos" ADD COLUMN "pagamentoLink" TEXT;
ALTER TABLE "pedidos" ADD COLUMN "pagamentoId" TEXT;
ALTER TABLE "pedidos" ADD COLUMN "pagamentoExpiraEm" TIMESTAMP(3);
ALTER TABLE "pedidos" ADD COLUMN "pagoEm" TIMESTAMP(3);

CREATE INDEX "pedidos_pagamentoStatus_idx" ON "pedidos"("pagamentoStatus");
