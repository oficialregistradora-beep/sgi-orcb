-- Central de Livros Digitais (Gestão Financeira, Etapa 3). Livros gerados pelo SGI em PDF com cabeçalho institucional,
-- termos de abertura e encerramento, paginação, totais e código de integridade. PDF preliminar (marca d'água) não é
-- guardado; PDF definitivo é guardado com hash, versão e situação. A assinatura digital ICP-Brasil é feita FORA do SGI
-- (assinador da Oficial, certificado A1 ou A3) e o arquivo assinado é importado: o SGI confere que é o mesmo PDF gerado
-- (assinatura incremental preserva o original) e registra a validação no verificador oficial. Retificação gera nova
-- versão; nada é sobrescrito.

-- Identificação da serventia nos livros (preenchida pela Oficial em Central de Livros → Identificação).
INSERT INTO settings (key, value, description) VALUES
  ('serventia.nome',      '""', 'Livros: nome oficial da serventia'),
  ('serventia.cns',       '""', 'Livros: Código Nacional de Serventia (CNS)'),
  ('serventia.comarca',   '""', 'Livros: comarca'),
  ('serventia.municipio', '""', 'Livros: município/UF'),
  ('serventia.titular',   '""', 'Livros: nome da Oficial Registradora (titular)'),
  ('serventia.cargo',     '"Oficial Registradora"', 'Livros: cargo de quem assina os termos'),
  ('livros.prazo_dia_util', '5', 'Livros: geração e assinatura até o N-ésimo dia útil do mês seguinte (CNFE-SC, art. 253)');

CREATE TABLE book_documents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  book_type       text NOT NULL CHECK (book_type IN ('LDARD','LIVRO_CAIXA','DEPOSITO_PREVIO','REGISTROS_FINANCEIROS','DIARIO_RESUMIDO')),
  period          text NOT NULL CHECK (period ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  specialty       text CHECK (specialty IN ('RI','RCPN','RTD','RCPJ')),   -- NULL = consolidado
  version         integer NOT NULL CHECK (version >= 1),
  book_number     text,                                                   -- numeração do livro (opcional)
  filename        text NOT NULL,
  pdf             bytea NOT NULL,
  pdf_sha256      text NOT NULL CHECK (pdf_sha256 ~ '^[0-9a-f]{64}$'),
  data_sha256     text NOT NULL CHECK (data_sha256 ~ '^[0-9a-f]{64}$'),  -- código de integridade dos lançamentos
  pages           integer NOT NULL CHECK (pages > 0),
  entries         integer NOT NULL CHECK (entries >= 0),
  status          text NOT NULL DEFAULT 'AGUARDANDO_ASSINATURA'
                  CHECK (status IN ('AGUARDANDO_ASSINATURA','ASSINADO','APRESENTADO','VISADO','COM_APONTAMENTOS','SUBSTITUIDO')),
  generated_by    uuid NOT NULL REFERENCES users(id),
  generated_at    timestamptz NOT NULL DEFAULT now(),
  signed_pdf      bytea,
  signed_sha256   text,
  signed_filename text,
  signed_by_name  text,                                                   -- signatário (conforme o verificador)
  signature_check text,                                                   -- resultado registrado da validação (ex.: verificador do ITI)
  signed_imported_by uuid REFERENCES users(id),
  signed_imported_at timestamptz,
  presented_on    date,
  presented_ref   text,                                                   -- nº do procedimento / comprovante de envio
  presented_notes text,
  rectifies_id    uuid REFERENCES book_documents(id),
  rectify_reason  text,
  CHECK (rectifies_id IS NULL OR length(trim(coalesce(rectify_reason, ''))) >= 5),
  CHECK ((signed_pdf IS NULL) = (signed_sha256 IS NULL)),
  UNIQUE (book_type, period, specialty, version)
);
CREATE INDEX ix_book_documents_period ON book_documents (period, book_type);
-- O PDF definitivo e seus dados são imutáveis; só avançam assinatura, apresentação e situação.
CREATE FUNCTION fn_book_document_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Livro gerado não é excluído (retificação gera nova versão).' USING ERRCODE = 'P0001'; END IF;
  IF (NEW.book_type, NEW.period, NEW.specialty, NEW.version, NEW.filename, NEW.pdf_sha256, NEW.data_sha256, NEW.pages, NEW.entries, NEW.generated_by, NEW.generated_at)
     IS DISTINCT FROM (OLD.book_type, OLD.period, OLD.specialty, OLD.version, OLD.filename, OLD.pdf_sha256, OLD.data_sha256, OLD.pages, OLD.entries, OLD.generated_by, OLD.generated_at)
     OR NEW.pdf IS DISTINCT FROM OLD.pdf THEN
    RAISE EXCEPTION 'PDF definitivo é imutável.' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.signed_pdf IS NOT NULL AND NEW.signed_pdf IS DISTINCT FROM OLD.signed_pdf THEN
    RAISE EXCEPTION 'Arquivo assinado já importado não é substituído.' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_book_document_guard BEFORE UPDATE OR DELETE ON book_documents FOR EACH ROW EXECUTE FUNCTION fn_book_document_guard();

INSERT INTO permissions (code, module, description, sensitive, scopable) VALUES
  ('livros.ver',     'Financeiro', 'Central de Livros: consultar e baixar livros e PDF preliminar', true, false),
  ('livros.gerar',   'Financeiro', 'Central de Livros: gerar PDF definitivo, importar o assinado e registrar a apresentação', true, false),
  ('livros.retificar', 'Financeiro', 'Central de Livros: retificar livro (nova versão, com justificativa)', true, false);
INSERT INTO role_permissions (role_id, permission_code, scope)
SELECT r.id, p.code, 'TODOS' FROM roles r, permissions p WHERE r.code = 'OFICIAL' AND p.code IN ('livros.ver','livros.gerar','livros.retificar');
INSERT INTO role_permissions (role_id, permission_code, scope)
SELECT r.id, 'livros.ver', 'TODOS' FROM roles r WHERE r.code = 'SUBSTITUTA_LEGAL';
