-- Ordem corretiva da Central de Livros (15/12/2026), ajustes 3, 4, 5, 6 e 8.
-- Nada já gravado é apagado ou alterado: reclassificação e anexos são registros novos, com histórico e auditoria.

-- Ajuste 3: reclassificação de despesas para rubricas do plano de contas (uma a uma ou em lote).
-- O pagamento continua imutável com a classificação congelada da época; os livros passam a usar a reclassificação mais recente.
CREATE TABLE expense_reclassifications (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  expense_id          uuid NOT NULL REFERENCES expenses(id),
  batch_id            uuid NOT NULL,
  from_category_id    uuid NOT NULL REFERENCES finance_categories(id),
  to_category_id      uuid NOT NULL REFERENCES finance_categories(id),
  from_classification jsonb,
  to_classification   jsonb NOT NULL,
  reason              text NOT NULL CHECK (length(trim(reason)) >= 5),
  created_by          uuid NOT NULL REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  CHECK (from_category_id <> to_category_id)
);
CREATE INDEX ix_expense_reclassifications_expense ON expense_reclassifications (expense_id, created_at DESC);
CREATE TRIGGER trg_expense_reclassifications_immutable BEFORE UPDATE OR DELETE ON expense_reclassifications FOR EACH ROW EXECUTE FUNCTION fn_block_mutation();

-- Ajuste 5: guia do ONR / ON-RCPN paga com atraso: o valor da guia vai ao Livro Diário Auxiliar; o pago (guia + juros) ao Livro Caixa.
ALTER TABLE expense_payments ADD COLUMN late_charges numeric(14,2) NOT NULL DEFAULT 0 CHECK (late_charges >= 0);

-- Ajuste 5: despesa com tratamento fiscal diferente do adotado no Livro Diário Auxiliar (CNN, art. 193-A, § 2º).
-- Cada marcação é um registro novo; vale a mais recente.
CREATE TABLE expense_fiscal_treatments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  expense_id  uuid NOT NULL REFERENCES expenses(id),
  differs     boolean NOT NULL,
  note        text,
  created_by  uuid NOT NULL REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT differs OR length(trim(coalesce(note, ''))) >= 5)
);
CREATE INDEX ix_expense_fiscal_treatments_expense ON expense_fiscal_treatments (expense_id, created_at DESC);
CREATE TRIGGER trg_expense_fiscal_treatments_immutable BEFORE UPDATE OR DELETE ON expense_fiscal_treatments FOR EACH ROW EXECUTE FUNCTION fn_block_mutation();

-- Ajuste 4: livro impresso por outro sistema (Livro de Controle de Depósito Prévio do Asgard), anexado por mês.
-- Com o anexo, o SGI não gera definitivo do mesmo livro no mesmo mês. Novo anexo do mesmo mês exige motivo (substituição).
CREATE TABLE book_external_files (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  book_type   text NOT NULL CHECK (book_type IN ('DEPOSITO_PREVIO')),
  period      text NOT NULL CHECK (period ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  source      text NOT NULL DEFAULT 'ASGARD' CHECK (source IN ('ASGARD')),
  filename    text NOT NULL,
  pdf         bytea NOT NULL,
  sha256      text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  sent_on     date NOT NULL,
  notes       text,
  replaces_id uuid REFERENCES book_external_files(id),
  replace_reason text,
  attached_by uuid NOT NULL REFERENCES users(id),
  attached_at timestamptz NOT NULL DEFAULT now(),
  CHECK (replaces_id IS NULL OR length(trim(coalesce(replace_reason, ''))) >= 5)
);
CREATE INDEX ix_book_external_files_period ON book_external_files (book_type, period, attached_at DESC);
CREATE TRIGGER trg_book_external_files_immutable BEFORE UPDATE OR DELETE ON book_external_files FOR EACH ROW EXECUTE FUNCTION fn_block_mutation();

-- Ajuste 8: Livro de Visitas e Correições só como indicação de situação (CNFE-SC, art. 242, § 1º).
INSERT INTO settings (key, value, description) VALUES
  ('livros.visitas_correicoes', '""', 'Livro de Visitas e Correições: onde constam os eventos (SCI, outro sistema da Corregedoria ou livro próprio)');

-- Categoria vigente da despesa: a da reclassificação mais recente ou, sem reclassificação, a gravada.
-- Despesa paga é imutável (fn_expense_guard): a reclassificação dela vive só em expense_reclassifications.
CREATE VIEW v_expense_category AS
SELECT e.id AS expense_id,
       coalesce((SELECT r.to_category_id FROM expense_reclassifications r WHERE r.expense_id = e.id ORDER BY r.created_at DESC LIMIT 1), e.category_id) AS category_id
  FROM expenses e;
