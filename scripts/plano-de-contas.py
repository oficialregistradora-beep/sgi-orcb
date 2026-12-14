"""Gera o plano de contas financeiro (rubricas do Asgard + classificação aprovada pela Oficial em 14/12/2026).

Uso: python3 scripts/plano-de-contas.py <lista-de-categorias-do-asgard.txt|nenhum>  -> escreve docs/plano-de-contas/plano-de-contas-2026.csv
     e docs/plano-de-contas/seed.sql (as inserções do plano, coladas na migração db/migrations/0027_plano_de_contas.sql).
Flags: Dedutível IR, Livro de Receita e Despesa (LDARD), Livro Caixa (Carnê-Leão), Livro Diário Resumido.
S = Sim, N = Não, C = condicionada -> gravada como Sim (pedido da administração) e marcada "validação pendente".
CNJ: F = Despesas de Funcionamento, L = Despesas Legais, O = Outras Despesas, X = não se aplica.
"""
import csv, sys, os

PARENTS = [
 ('01','Pessoal e encargos'),('02','Imóvel e instalações'),('03','Materiais de consumo'),('04','Tecnologia da informação'),
 ('05','Obras, reformas e infraestrutura'),('06','Serviços de terceiros'),('07','Gestão e preservação do acervo'),('08','Segurança patrimonial'),
 ('09','Capacitação e qualidade'),('10','Comunicação institucional'),('11','Despesas bancárias'),('12','Diligências e despesas postais próprias'),
 ('13','Tributos e obrigações legais próprias'),('14','Outras despesas institucionais'),('15','Repasses de terceiros'),
 ('16','Repasses legais e tributos de terceiros'),('17','Emolumentos diferidos de antigos responsáveis'),('18','Retenções trabalhistas'),
 ('19','Devoluções e restituições'),('20','Movimentações financeiras'),
 ('21','Fundos obrigatórios de implementação e custeio dos registros eletrônicos'),
]
# name -> (flags DLCR, cnj, nature or None, review_note or None)
D = {}
def add(parent, names, flags='SSSS', cnj='F', nature=None, note=None):
    for n in names:
        f, c, nat, nt = flags, cnj, nature, note
        if isinstance(n, tuple):
            n, *rest = n
            if rest: f = rest[0]
            if len(rest) > 1: c = rest[1]
            if len(rest) > 2: nat = rest[2]
        assert n not in D, n
        D[n] = (parent, f, c, nat, nt)

C = 'CSCS'
add('01', ['Salários','Horas extras','Adicional de sobreaviso','Gratificações salariais','Adicionais trabalhistas','Comissões salariais','13º salário','Férias',
  'Terço constitucional de férias','Verbas rescisórias','Aviso-prévio indenizado','FGTS','Multa rescisória do FGTS','INSS patronal','Vale-transporte',
  ('Vale-alimentação',C),('Vale-refeição',C),('Plano de saúde dos empregados',C),('Plano odontológico dos empregados',C),('Seguro de vida dos empregados',C),
  'Exames admissionais','Exames demissionais','Exames periódicos','Medicina ocupacional','Segurança do trabalho','Equipamentos de proteção individual',
  'Uniformes profissionais','Recrutamento e seleção',('Serviços de gestão de pessoas',C),'Sistema de controle de ponto',
  ('Bolsa-auxílio de estagiários',C),('Seguro obrigatório de estagiários',C)])
add('02', ['Aluguel da serventia','Aluguel de imóvel para guarda de acervo',('Aluguel de garagem institucional',C),'Condomínio','IPTU','Taxa de coleta de lixo',
  'Seguro patrimonial','Seguro contra incêndio','Energia elétrica','Água e esgoto','Gás','Serviços de limpeza','Dedetização','Manutenção predial',
  'Manutenção elétrica','Manutenção hidráulica','Manutenção de ar-condicionado','Manutenção de elevadores','Reparos em portas e janelas',
  'Pintura de manutenção','Serviços de chaveiro','Manutenção de extintores','Locação de mobiliário','Locação de equipamentos'])
add('03', ['Material de expediente','Papelaria','Papel para impressão','Toner e cartuchos','Etiquetas','Envelopes','Pastas e classificadores',
  'Materiais para arquivamento','Materiais para encadernação','Suprimentos consumíveis de informática','Material gráfico institucional',
  'Material de limpeza','Material de higiene','Material descartável','Água mineral',('Material de copa consumível',C),('Café e insumos de copa',C),
  'Materiais de conservação de livros'])
add('04', ['Sistema de automação registral — ASGARD','Sistema financeiro — Officer','Google Workspace','Licenças periódicas de software',
  ('Ferramentas de inteligência artificial',C),'Certificados digitais','Assinatura eletrônica','Serviços de informática','Suporte técnico',
  'Manutenção de computadores','Manutenção de servidores','Manutenção de impressoras','Manutenção de scanners','Internet','Telefonia fixa',
  'Telefonia móvel institucional','Hospedagem de site','Registro de domínio','Manutenção de site institucional','Armazenamento em nuvem',
  'Serviços de backup','Antivírus','Firewall — licença periódica','Segurança cibernética','Monitoramento de infraestrutura','Testes de vulnerabilidade',
  'Serviços de recuperação de dados','Locação de equipamentos de informática','Outsourcing de impressão'])
add('05', ['Reforma estrutural','Ampliação das instalações','Construção de dependências','Instalação de divisórias permanentes',
  'Infraestrutura elétrica permanente','Infraestrutura lógica permanente','Infraestrutura hidráulica permanente','Projeto arquitetônico para reforma',
  'Projeto de engenharia para obra','Projeto de interiores','Adequações estruturais de acessibilidade','Instalação de infraestrutura de climatização',
  'Instalação de infraestrutura de segurança'], flags='NSNS')
add('06', ['Honorários contábeis',('Assessoria fiscal e tributária',C),('Assessoria jurídica institucional',C),('Consultoria trabalhista',C),
  ('Consultoria em LGPD',C),'Encarregado de proteção de dados','Consultoria de segurança da informação',('Consultoria técnica registral',C),
  ('Consultoria em gestão administrativa',C),('Auditoria financeira',C),('Auditoria de processos',C),('Auditoria de segurança',C),
  'Serviços de engenharia — manutenção',('Serviços técnicos de acessibilidade',C),'Serviços terceirizados de limpeza','Serviços terceirizados de vigilância',
  ('Serviços de tradução institucional',C)])
add('07', ['Digitalização de livros','Digitalização de documentos','Restauração de livros','Conservação de documentos','Encadernação de livros',
  'Tratamento de acervo','Higienização de acervo','Indexação de documentos','Guarda terceirizada de documentos','Descarte seguro de documentos',
  ('Transporte contratado de acervo',C)])
add('08', ['Monitoramento de alarmes','Monitoramento de câmeras','Segurança privada','Manutenção de alarmes','Manutenção de câmeras',
  'Manutenção de controle de acesso','Locação de equipamentos de segurança',('Seguro de responsabilidade civil profissional',C)])
add('09', [('Cursos técnicos registrais',C),'Treinamento de empregados','Treinamento em LGPD','Treinamento em segurança da informação',
  'Treinamento em atendimento',('Inscrição em congressos profissionais',C),('Inscrição em seminários profissionais',C),('Livros técnicos profissionais',C),
  ('Assinaturas de periódicos jurídicos',C),('Assinaturas de bases jurídicas',C),('Consultoria PQTA',C),('Inscrição no PQTA',C),('Auditoria PQTA',C),
  ('Consultoria ISO',C),('Certificação ISO',C),('Auditoria ISO',C),('Hospedagem para capacitação profissional',C),
  ('Deslocamento para capacitação profissional','NSNS')])
add('10', [('Comunicação institucional',C),('Desenvolvimento de identidade visual',C),('Design gráfico institucional',C),'Material informativo ao usuário',
  'Impressão de cartilhas e orientações',('Serviços de sinalização de acessibilidade',C),'Sistema de avaliação de atendimento',
  'Sistema de gerenciamento de filas','Serviços de comunicação com usuários'])
add('11', ['Tarifa de manutenção de conta institucional',('Tarifa de emissão de boletos própria','CCCS'),'Tarifas de transferências institucionais',
  'Tarifas bancárias administrativas','Locação de equipamento de pagamento',('Juros de financiamento institucional','CCCS','O'),
  ('Encargos financeiros próprios','CCCS','O')])
add('12', [('Diligências próprias — serviços contratados',C),'Correios — despesas administrativas','Postagens institucionais',('Serviços de mensageria',C),
  ('Transporte contratado de documentos',C),('Publicações de responsabilidade da serventia',C),('Deslocamentos institucionais próprios','NSNS'),
  ('Combustível de uso institucional','NSNS'),('Estacionamento em diligências institucionais','NSNS'),('Pedágios em deslocamentos institucionais','NSNS')])
add('13', [('ISSQN próprio suportado pela serventia','SSSS','F','TRIBUTO_PROPRIO'),('Taxas de licenciamento institucional',C),('Taxas de funcionamento próprias',C),
  ('Taxas de fiscalização próprias',C),'Taxas de vistoria institucional','Taxas do Corpo de Bombeiros','Emolumentos pagos a terceiros pela serventia',
  ('Contribuições compulsórias próprias',C)], note='Categoria CNJ a confirmar na parametrização do Justiça Aberta.')
add('14', [('Mensalidade ANOREG','NCNS','O'),('Mensalidade IRIB','NCNS','O'),('Mensalidade ARPEN','NCNS','O'),('Mensalidade IRTDPJ','NCNS','O'),
  ('Contribuições associativas facultativas','NCNS','O'),('Confraternização institucional','NCNS','O'),('Presentes institucionais aos empregados','NCNS','O'),
  ('Premiações não salariais','CCCS','O'),('Brindes institucionais','NCNS','O'),('Decoração natalina consumível','NCNS','O'),
  ('Serviços de decoração institucional','NCNS','F'),('Serviços de paisagismo institucional','NCNS','O'),('Despesas de eventos institucionais','CCCS','O')],
  note='Admissibilidade condicionada à finalidade institucional, documentação e razoabilidade (CNFE-SC, art. 247).')
add('15', ['Repasse ao juiz de paz','Repasse de publicação de edital','Repasse de Correios','Repasse de postagens de interesse do usuário',
  'Repasse de diligências custeadas pelo usuário','Repasse às centrais eletrônicas','Repasse ao ONR — valores de terceiros',
  'Repasse à CRC — valores de terceiros','Repasse ao ON-RTDPJ — valores de terceiros','Repasse a outras serventias',
  'Repasse de certidões de outras serventias','Encargos de intermediação financeira — art. 244, VI','Encargos de parcelamento — art. 244, VI',
  'Taxas de cartão abrangidas pelo art. 244, VI','Outros repasses de terceiros'], flags='NNNN', cnj='X', nature='REPASSE_TERCEIROS',
  note='Mero repasse (CNFE-SC, art. 244): escriturar no Livro de Controle de Depósito Prévio, não no LDARD. Categoria CNJ a verificar.')
add('16', ['Recolhimento de FRJ arrecadado','ISSQN por substituição tributária','Recolhimento de FACE arrecadada','Repasse de fundos compulsórios de terceiros',
  ('Repasse de tributos retidos de terceiros','NNNN','X')], flags='NNNN', cnj='L', nature='REPASSE_LEGAL',
  note='Não é despesa própria (CNFE-SC, art. 243, § 11); aparece nos campos informativos do LDARD. Categoria CNJ sugerida, a confirmar.')
add('17', ['Emolumentos diferidos devidos ao antigo delegatário','FRJ vinculado aos valores do antigo delegatário','ISS vinculado aos valores do antigo delegatário'],
  flags='NSNS', cnj='X', nature='DESPESA_NAO_DEDUTIVEL', note='Regra especial do CNFE-SC, art. 245 (receita e depois despesa). Categoria CNJ a verificar.')
add('18', ['INSS retido dos empregados','IRRF retido dos empregados','Pensão alimentícia retida em folha','Consignados descontados dos empregados',
  'Contribuição sindical retida','Coparticipação de plano de saúde dos empregados'], flags='NNNN', cnj='X', nature='RETENCAO',
  note='Retenção já compreendida na folha bruta: não lançar de novo como despesa.')
add('19', ['Devolução de depósito prévio','Devolução de saldo remanescente','Devolução de pagamento em duplicidade',
  ('Estorno de recebimento indevido','NNNN','X','ESTORNO'),('Restituição de emolumentos','NSCC','X'),('Restituição de FRJ','NSNC','X'),
  'Restituição de valores de terceiros'], flags='NNNN', cnj='X', nature='RESTITUICAO',
  note='Restituição não é despesa operacional; emolumentos e FRJ restituídos entram a débito da receita (CNFE-SC, art. 243, § 9º).')
add('20', [('Transferência entre contas institucionais','NNNN','X','TRANSFERENCIA_INTERNA'),('Transferência de caixa para banco','NNNN','X','TRANSFERENCIA_INTERNA'),
  ('Suprimento de caixa','NNNN','X','TRANSFERENCIA_INTERNA'),'Aplicação financeira de recursos próprios','Caução locatícia restituível',
  'Amortização do principal de empréstimo',('Adiantamento a fornecedor','NNNN','X','ADIANTAMENTO'),('Adiantamento salarial','NNNN','X','ADIANTAMENTO'),
  'Liquidação de fatura de cartão já escriturada'], flags='NNNN', cnj='X', nature='MOVIMENTACAO_FINANCEIRA')
add('21', ['FIC-SREI — ONR','FIC-RTDPJ — ON-RTDPJ','FIC-RCPN — ON-RCPN'], flags='CSCS', cnj='L',
  note='Fundo obrigatório (FIC) incluído pelo Asgard e ausente da tabela aprovada: dedutibilidade e Categoria CNJ a confirmar com o contador.')

LEGACY = ['Despesas canceladas ou Modifivadas', 'Não Dedutível - CANCELADAS OU ALTERADAS']
CNJ = {'F': 'DESPESAS_FUNCIONAMENTO', 'L': 'DESPESAS_LEGAIS', 'O': 'OUTRAS_DESPESAS', 'X': 'NAO_SE_APLICA'}

def asgard_names(path):
    """Lista de categorias da aba Configuracao, uma por linha (extraída do modelo com scripts/asgard-config.ts)."""
    with open(path, encoding='utf-8') as fh:
        lines = [l.rstrip('\n') for l in fh if l.strip()]
    return lines[1:] if lines and lines[0] == 'Categoria' else lines

rows = []
seq = {}
for name, (p, f, c, nat, note) in D.items():
    seq[p] = seq.get(p, 0) + 1
    review = 'C' in f
    val = lambda ch: 'S' if ch in 'SC' else 'N'
    ded, ldard, lc, dr = (val(ch) for ch in f)
    nature = nat or ('DESPESA_DEDUTIVEL' if ded == 'S' else 'DESPESA_NAO_DEDUTIVEL')
    notes = [x for x in [note, 'Classificação condicionada convertida em Sim por decisão da administração: validação jurídica e tributária pendente.' if review else None] if x]
    rows.append(dict(codigo=f'PC{p}_{seq[p]:03d}', categoria_pai=p, nome=name, ativo='S', dedutivel_ir=ded, livro_receita_despesa=ldard,
      livro_caixa=lc, diario_resumido=dr, categoria_cnj=CNJ[c], natureza=nature, validacao_pendente='S' if (review or '*' in c or note and 'confirmar' in note or note and 'verificar' in note) else 'N',
      classificacao_original=f, observacoes=' '.join(notes)))

if len(sys.argv) > 1 and sys.argv[1] != 'nenhum':
    names = asgard_names(sys.argv[1])
    parents_in = [n for n in names if __import__('re').match(r'^\d\d - ', n)]
    rubrics = [n for n in names if n not in parents_in and n not in LEGACY]
    missing = [n for n in rubrics if n not in D]
    extra = [n for n in D if n not in rubrics]
    assert not missing and not extra, (missing, extra)
    assert len(parents_in) == 21, parents_in
    print(f'OK: {len(rubrics)} rubricas do Asgard classificadas; {len(parents_in)} categorias pai; {len(LEGACY)} marcadores legados.')

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
with open(os.path.join(root, 'docs/plano-de-contas/plano-de-contas-2026.csv'), 'w', newline='', encoding='utf-8') as fh:
    w = csv.DictWriter(fh, fieldnames=list(rows[0].keys()), delimiter=';')
    w.writeheader(); w.writerows(rows)

q = lambda s: "'" + s.replace("'", "''") + "'" if s is not None else 'NULL'
sql = []
sql.append('-- Categorias Pai (20 da tabela aprovada + 21, FIC, presente no Asgard).')
sql.append('INSERT INTO finance_parent_categories (code, name, sort_order) VALUES\n  ' + ',\n  '.join(f"({q(c)}, {q(n)}, {int(c)*10})" for c, n in PARENTS) + ';')
sql.append('-- Rubricas: nome exatamente como no Asgard (aba Configuracao). Se já existir categoria com o mesmo nome, ela é adotada e classificada.')
vals = []
for r in rows:
    vals.append('(' + ', '.join([q(r['codigo']), q(r['nome']), q('PESSOAL' if r['categoria_pai']=='01' else 'DESPESA_VARIAVEL'),
      f"(SELECT id FROM finance_parent_categories WHERE code = {q(r['categoria_pai'])})",
      'true' if r['dedutivel_ir']=='S' else 'false','true' if r['livro_receita_despesa']=='S' else 'false','true' if r['livro_caixa']=='S' else 'false',
      'true' if r['diario_resumido']=='S' else 'false', q(r['categoria_cnj']), q(r['natureza']), 'true' if r['validacao_pendente']=='S' else 'false',
      q(r['classificacao_original']), q(r['observacoes'] or None), q(r['nome'])]) + ')')
sql.append("""INSERT INTO finance_categories (code, name, kind, parent_id, deductible, in_ldard, in_livro_caixa, in_diario_resumido, cnj_category, nature,
                                needs_review, original_flags, notes, asgard_type) VALUES
  """ + ',\n  '.join(vals) + """
ON CONFLICT (name) DO UPDATE SET parent_id = EXCLUDED.parent_id, deductible = EXCLUDED.deductible, in_ldard = EXCLUDED.in_ldard,
  in_livro_caixa = EXCLUDED.in_livro_caixa, in_diario_resumido = EXCLUDED.in_diario_resumido, cnj_category = EXCLUDED.cnj_category,
  nature = EXCLUDED.nature, needs_review = EXCLUDED.needs_review, original_flags = EXCLUDED.original_flags, notes = EXCLUDED.notes,
  asgard_type = EXCLUDED.asgard_type, legacy = false;""")
with open(os.path.join(root, 'docs/plano-de-contas/seed.sql'), 'w', encoding='utf-8') as fh:
    fh.write('\n'.join(sql) + '\n')
print(f'{len(rows)} rubricas escritas.')
