-- Livro de Controle de Depósito Prévio (Gestão Financeira, Etapa 2) — CNFE-SC, arts. 244, 256-A e 256-B
-- (Provimento CGJ-SC 38/2026). Cada depósito: protocolo, especialidade, data e valor recebidos; cada movimentação:
-- conversão em emolumentos, repasse (art. 244), diligência, publicação, postagem, restituição ou consignação.
-- O saldo é calculado; utilização acima do saldo só com autorização registrada da Oficial. Depósito não é receita
-- própria: a receita nasce na conversão em emolumentos. Restituição de ofício em até 60 dias (parametrizável).
-- Registros imutáveis: correção por estorno da movimentação.

INSERT INTO settings (key, value, description) VALUES
  ('deposito_previo.prazo_restituicao_dias', '60', 'Depósito prévio: prazo (dias) para restituir o saldo após o encerramento do protocolo (CNFE-SC, art. 256-B, § 3º)'),
  ('deposito_previo.aviso_antecedencia_dias', '10', 'Depósito prévio: antecedência (dias) do aviso de restituição a vencer');

CREATE SEQUENCE prepaid_deposit_seq;

CREATE TABLE prepaid_deposits (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number             text NOT NULL UNIQUE,                     -- DP-AAAA-000001
  specialty          text NOT NULL CHECK (specialty IN ('RI','RCPN','RTD','RCPJ')),
  protocol           text NOT NULL CHECK (length(trim(protocol)) BETWEEN 1 AND 40),
  interested_name    text NOT NULL CHECK (length(trim(interested_name)) BETWEEN 2 AND 200),
  interested_doc_enc text,                                    -- CPF/CNPJ cifrado (dado pessoal)
  interested_doc_last4 text,
  received_on        date NOT NULL,
  amount             numeric(14,2) NOT NULL CHECK (amount > 0),
  method             text NOT NULL CHECK (method IN ('DINHEIRO','PIX','CARTAO_DEBITO','CARTAO_CREDITO','DEPOSITO','BOLETO','TRANSFERENCIA')),
  account            text CHECK (account IS NULL OR length(account) <= 120),   -- conta de recebimento
  refund_bank_enc    text,                                    -- dados bancários para restituição (cifrados), pedidos no protocolo
  notes              text,
  protocol_closed_on date,                                    -- encerramento do protocolo: inicia o prazo de restituição
  close_reason       text,
  refund_due_on      date,
  created_by         uuid NOT NULL REFERENCES users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK ((protocol_closed_on IS NULL) = (refund_due_on IS NULL))
);
CREATE INDEX ix_prepaid_deposits_protocol ON prepaid_deposits (specialty, protocol);
CREATE INDEX ix_prepaid_deposits_received ON prepaid_deposits (received_on);
-- Valor, data, protocolo e especialidade não se reescrevem (correção: estorno das movimentações e novo depósito).
CREATE FUNCTION fn_prepaid_deposit_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Depósito prévio não é excluído.' USING ERRCODE = 'P0001'; END IF;
  IF (NEW.number, NEW.specialty, NEW.protocol, NEW.received_on, NEW.amount, NEW.method, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.number, OLD.specialty, OLD.protocol, OLD.received_on, OLD.amount, OLD.method, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'Dados do recebimento são imutáveis.' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_prepaid_deposit_guard BEFORE UPDATE OR DELETE ON prepaid_deposits FOR EACH ROW EXECUTE FUNCTION fn_prepaid_deposit_guard();

CREATE TABLE prepaid_movements (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deposit_id      uuid NOT NULL REFERENCES prepaid_deposits(id),
  kind            text NOT NULL CHECK (kind IN ('CONVERSAO','REPASSE','DILIGENCIA','PUBLICACAO','POSTAGEM','RESTITUICAO','CONSIGNACAO','ESTORNO')),
  occurred_on     date NOT NULL,
  amount          numeric(14,2) NOT NULL CHECK (amount > 0),
  category_id     uuid REFERENCES finance_categories(id),     -- rubrica do repasse (ex.: Repasse ao juiz de paz)
  description     text,
  reference       text,                                       -- comprovante, guia, selo do ato convertido etc.
  reverses_id     uuid UNIQUE REFERENCES prepaid_movements(id),
  over_balance_reason text,                                   -- utilização acima do saldo, autorizada pela Oficial
  created_by      uuid NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'ESTORNO') = (reverses_id IS NOT NULL)),
  CHECK (kind <> 'ESTORNO' OR length(trim(coalesce(description, ''))) >= 3)
);
CREATE INDEX ix_prepaid_movements_deposit ON prepaid_movements (deposit_id, occurred_on);
CREATE TRIGGER trg_prepaid_movements_immutable BEFORE UPDATE OR DELETE ON prepaid_movements FOR EACH ROW EXECUTE FUNCTION fn_block_mutation();

INSERT INTO permissions (code, module, description, sensitive, scopable) VALUES
  ('deposito_previo.lancar',     'Financeiro', 'Depósito prévio: registrar o recebimento (protocolo, valor, forma) e os dados para restituição', false, false),
  ('deposito_previo.movimentar', 'Financeiro', 'Depósito prévio: conversão em emolumentos, repasses, restituições, encerramento do protocolo e estornos', true, false),
  ('deposito_previo.ver',        'Financeiro', 'Depósito prévio: livro, saldos, restituições pendentes e relatórios', true, false);
INSERT INTO role_permissions (role_id, permission_code, scope)
SELECT r.id, p.code, 'TODOS' FROM roles r, permissions p
 WHERE r.code IN ('OFICIAL','SUBSTITUTA_LEGAL') AND p.code IN ('deposito_previo.lancar','deposito_previo.movimentar','deposito_previo.ver');

-- Avisos de restituição já enviados (um por depósito e situação: a vencer / vencida).
CREATE TABLE prepaid_alerts (
  deposit_id  uuid NOT NULL REFERENCES prepaid_deposits(id),
  kind        text NOT NULL CHECK (kind IN ('A_VENCER','VENCIDA')),
  sent_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (deposit_id, kind)
);
