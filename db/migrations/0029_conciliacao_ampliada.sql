-- Conciliação ampliada (Gestão Financeira, Etapa 2): vínculos entre linhas de extrato e lançamentos, permitindo
-- uma linha com vários lançamentos (ex.: depósito do dia com vários PIX) e vários lançamentos/linhas com um só
-- (ex.: pagamento parcelado). Alvos: lançamento do caixa, despesa paga (débitos do banco) e depósito prévio
-- (créditos) ou sua restituição (débitos). Situações: conciliada, parcial, divergente, duplicada, não conciliada,
-- a identificar. Cartão: valor líquido para apurar taxas e diferenças de liquidação.

ALTER TABLE cash_statement_lines
  ADD COLUMN net_amount    numeric(14,2),                     -- extrato da maquininha: valor líquido (bruto − taxa)
  ADD COLUMN review_status text CHECK (review_status IN ('A_IDENTIFICAR','JUSTIFICADA')),
  ADD COLUMN review_note   text,
  ADD COLUMN reviewed_by   uuid REFERENCES users(id),
  ADD COLUMN reviewed_at   timestamptz,
  ADD CONSTRAINT ck_cash_statement_lines_review CHECK (review_status IS NULL OR length(trim(coalesce(review_note, ''))) >= 3);

CREATE TABLE cash_recon_links (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  line_id      uuid NOT NULL REFERENCES cash_statement_lines(id) ON DELETE CASCADE,
  target_type  text NOT NULL CHECK (target_type IN ('CAIXA','DESPESA','DEPOSITO','RESTITUICAO')),
  target_id    uuid NOT NULL,                               -- cash_entries / expense_payments.expense_id / prepaid_deposits / prepaid_movements
  amount       numeric(14,2) NOT NULL CHECK (amount > 0),   -- parte da linha atribuída a este lançamento
  group_id     uuid NOT NULL,                               -- vínculos criados juntos (conciliação múltipla)
  note         text,
  linked_by    uuid REFERENCES users(id),                   -- NULL = automático
  approved_by  uuid REFERENCES users(id),
  linked_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (line_id, target_type, target_id)
);
CREATE INDEX ix_cash_recon_links_target ON cash_recon_links (target_type, target_id);

-- Conciliações já feitas (uma linha ↔ um lançamento do caixa) passam a ser vínculos.
INSERT INTO cash_recon_links (line_id, target_type, target_id, amount, group_id, linked_by, linked_at)
SELECT l.id, 'CAIXA', l.matched_entry_id, abs(l.amount), gen_random_uuid(), l.matched_by, coalesce(l.matched_at, now())
  FROM cash_statement_lines l WHERE l.matched_entry_id IS NOT NULL;

-- Várias linhas podem apontar o mesmo lançamento (valor recebido em partes): a unicidade passa a ser dos vínculos.
DROP INDEX ux_cash_statement_lines_entry;
