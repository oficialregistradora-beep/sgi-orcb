# Manual do administrador (Oficial Registradora e delegados)

## Primeiros passos
1. **Configurações → Setores e cargos**: ajustar a estrutura (os cinco setores iniciais já existem).
2. **Configurações → Jornadas**: conferir a jornada padrão 08–12/13–17 e criar jornadas individuais. A tolerância do art. 58 §1º vem ligada por padrão (pendente de validação jurídica).
3. **Configurações → Feriados**: incluir feriados estaduais e municipais de Capivari de Baixo (os nacionais de 2026–2027 já constam).
4. **Equipe → Admitir funcionário**: matrícula, cargo, setor, jornada e e-mail institucional (cria o acesso de Colaborador).
   - **Quem já trabalhava antes do sistema:** informe a data real de admissão e, em **Início do controle no sistema**, a data da implantação. A apuração da jornada começa nessa data — sem ela, todos os dias desde a admissão apareceriam como faltas (o sistema exige a data quando a admissão tem mais de 31 dias). Pode ser alterada na ficha enquanto não houver marcações ou ocorrências analisadas antes da nova data.
   - **Férias já gozadas antes da implantação:** em *Férias* (abrindo o funcionário), quadro **Férias anteriores à implantação** — um lançamento por período aquisitivo, com a origem da informação (aviso/recibo de férias). Assim os períodos quitados não aparecem como vencidos.
   - **Faltas do controle anterior (art. 130):** na *Conferência das faltas* de um período iniciado antes da implantação, informe as faltas injustificadas do controle anterior e a origem na observação; elas entram na memória de cálculo.
   - **Banco de horas anterior:** o sistema não importa saldo de banco de horas. Recomenda-se quitar (compensar ou pagar) o banco do controle anterior até a implantação, para que todos comecem com saldo zero — decisão da Oficial, a validar com o jurídico.
5. Na ficha do funcionário: cadastrar o **acordo de banco de horas** com a referência do instrumento assinado, os dados sensíveis e o salário (reautenticação exigida).
6. **Usuários e permissões**: atribuir *Substituta Legal* e *Coordenação de setor* (com setor coordenado). Para substituições temporárias, informar a data final.

## Rotina mensal sugerida
1. Diariamente ou semanalmente: **Ocorrências** — decidir horas extras (banco ou pagamento) e diferenças (abono, compensação com banco ou falta não justificada, com fundamentação).
2. **Solicitações → Para decidir**: correções, compensações e autorizações prévias.
3. Após o fim do mês: cada funcionário gera e assina o espelho e o extrato (**Meus documentos**); a gestão aprova em **Aguardando aprovação**. Contestações exigem análise escrita.
4. **Relatórios**: exportar o CSV para a contabilidade.
5. **Configurações → Competências**: fechar o mês (exige zero pendências). A reabertura exige motivo.
6. **Banco de horas** de cada funcionário: verificar créditos a vencer e vencidos; registrar pagamentos em folha.

## Segurança
- Perda de celular: **Usuários → selecionar → Redefinir autenticador** (invalida também os códigos de reserva da pessoa).
- **Códigos de reserva:** cada pessoa gera os seus em *Minha segurança* (10 códigos de uso único, mostrados uma vez). Oriente todos a gerar e guardar.
- **Emergência (Oficial sem acesso ao segundo fator):** Cloud Shell → `cd ~/sgi-orcb && bash deploy/gcp-emergencia.sh` → e-mail institucional → opção 1 (e-mail pessoal), 2 (redefinir o aplicativo) ou 3 (os dois) → `EMERGENCIA`. Executa um job temporário (apagado ao final) e registra na auditoria quem executou. A própria Oficial cadastra o e-mail pessoal em *Minha segurança*.
- **Código por e-mail pessoal:** em *Usuários e permissões* → pessoa → *Liberar código por e-mail* (e-mail pessoal, fora do domínio; motivo; reautenticação). Alternativa menos segura que o aplicativo — só para quem não pode usá-lo. Exige o envio pelo Gmail ligado uma vez (`bash deploy/gcp-producao.sh --ligar-email` + delegação no admin.google.com; ver `29-guia-producao.md`).
- Afastamento ou desligamento: suspender o usuário ou registrar o desligamento (revoga sessões na hora).
- Mensalmente: **Auditoria → Verificar integridade da cadeia**. Qualquer alerta aciona o plano de resposta a incidentes.
- Parâmetros (inatividade, reautenticação, alertas, divisor e adicional) ficam em **Configurações → Parâmetros**.

## Fase 2c — rotinas novas
- **Férias:** antes de aprovar, abra *Férias* do funcionário → *Conferência das faltas do período aquisitivo*. Faltas integrais ainda sem decisão bloqueiam a conferência; decida-as antes em *Ocorrências*. A conferência registra a faixa do art. 130 e a memória de cálculo.
- **Regras jurídicas** (*Configurações → Regras jurídicas*): as regras da CCT SC000957/2026 já vêm cadastradas como pendentes (cláusulas 8, 17 e 20). Confira cada uma com o texto da CCT e use *Registrar validação* (nome e cargo de quem conferiu, data e observação); a partir daí a regra passa a valer. Para CCT nova, cadastre as regras com fundamento e fonte e encerre a vigência das anteriores. Regras históricas nunca valem.
- **CCT 2026/2027, cl. 17:** com as regras validadas, a folga integral só começa na segunda ou sexta (os dias seguintes de uma folga contínua são aceitos) e a hora extra em sábado, domingo ou feriado não vai ao banco — em *Ocorrências*, escolha *Pagamento como extra* ou a exceção (casamento; curso/palestra em sábado, até 4 por ano). Plantão do RCPN é exceção automática.
- **Modelos de checklist** (*Configurações → Modelos de checklist*): *Editar (nova versão)* → ajustar itens → *Publicar*. Checklists já abertos não mudam.
- **Plantões:** se o substituto atendeu, troque o responsável antes de fechar. O sistema avisa quando há chamado registrado pelo substituto.

## Fase 3 — gestão documental
- **Categorias** (*Gestão documental → Categorias*): ajuste a revisão periódica e, após definir a tabela de temporalidade, o prazo de retenção **com o fundamento**. Sem prazo, o descarte permanece bloqueado.
- **Aprovações:** *Gestão documental → Aprovações* lista as versões aguardando a decisão da Oficial, inclusive as que ela elaborou (autoaprovação registrada), e os **Responsáveis a conferir**. A Substituta Legal só aprova com autorização em *Configurações → Gestão documental* (prazo e motivo; revogável; termina sozinha).
- **Revisões:** *Gestão documental → Revisões* mostra revisões vencidas ou próximas; o responsável recebe aviso automático uma vez por data.
- **Confidenciais:** indique nominalmente as pessoas. A Substituta Legal, mesmo com gestão documental, só vê o documento se estiver na lista.
- **Cobertura de ciência:** no documento, quadro *Ciência da versão N*.
- **Rotina diária opcional:** o agendador (`/api/cron/processar`) também envia os avisos de revisão.

## Fase 4a — tarefas, projetos, rotinas e processos
- **Rotinas** (*Rotinas e processos → Rotinas recorrentes*): cadastre as atividades fixas (ex.: centrais 4×/dia com horários 09:00, 11:00, 14:00, 16:00; notificações e matrículas eletrônicas com bloco 16:00–17:00). As tarefas aparecem sozinhas a cada dia.
- **Processos** (*Modelos de processo*): uma etapa por linha (título | prazo | papel | aprovação s/n | documentos). Ao iniciar, as etapas viram tarefas em sequência.
- **Encaminhamentos:** questões ordinárias chegam à Substituta Legal; complexas, à Oficial. Registre a decisão na própria tarefa.
- **Projetos:** sugestões do planejamento (POPs, PQTA 2027, Segurança da Informação…) aparecem ao digitar o nome.

## Fase 4b — financeiro gerencial
- **Antes de usar:** cadastre centros de custo e fornecedores; ajuste categorias; registre o orçamento do ano (*Orçamento*).
- **Controle de caixa:** *Controle de caixa → Caixas* cadastra cada caixa (individual por funcionária ou compartilhado, como o Apoio), setor, fundo de troco e operadoras. A Bárbara faz a sangria e o fechamento do dia (pode ser na manhã do dia útil seguinte), confere os dias (um botão por dia) e dá a aprovação final do mês; cada aba do caixa é uma permissão ("Caixa: …", módulo Financeiro) na Matriz de permissões — as caixas, por padrão, só têm Frente de caixa e Troco; extratos do banco, da maquininha e o livro de depósito prévio entram em *Conciliação*. Detalhes no manual completo, seção 6A.
- **Sessão:** desde a v18, a sessão vale até a meia-noite ou até fechar o navegador, sem queda por inatividade (`sessao.expira_fim_do_dia`; `sessao.inatividade_minutos` = 0).
- **Ficha ligada ao e-mail errado:** se a pessoa entra por uma conta sem ficha (não vê *Minha jornada*), abra essa conta em *Usuários e permissões* → **Ligar esta conta a uma ficha** → escolha a ficha. A conta antiga é revogada e os papéis passam para a conta em uso; o autenticador é mantido.
- **Acesso ao financeiro (por pessoa):** ninguém vê o financeiro até a Oficial habilitar, em *Usuários e permissões* → pessoa → *Financeiro — o que esta pessoa vê*: **Ver todo o financeiro** (administração) ou **centros de custo** escolhidos. O papel define o que a pessoa faz; o acesso define onde. Receitas, centros/categorias, lançamento mensal, importação e planilha do Asgard são só da administração. Avisos de aprovação e de pagamento vão apenas para quem alcança o centro de custo.
- **Solicitações à administração:** aparecem em *Solicitações → Recebidas pela administração* para a Oficial e para quem tem a permissão *Atender solicitações à administração* (por padrão, a Substituta; ajustável na *Matriz de permissões*). Pedidos "somente para a Oficial" só ela vê.
- **Três pessoas:** quem solicita não aprova; quem solicita ou aprova não paga. Designe uma pessoa para *Registrar pagamentos* (papel próprio, criado em *Usuários e permissões*), diferente de quem aprova. O painel avisa quando uma despesa aprovada não tem quem a pague.
- **A Oficial pode fazer tudo** (decisão da serventia na homologação): com `financeiro.oficial_sem_segregacao` = Sim (padrão), a Oficial pode solicitar, aprovar e pagar a mesma despesa; a auditoria registra “segregação dispensada por parâmetro”. Vale só para a Oficial — as demais pessoas seguem a regra das três pessoas — e só ela pode desligar o parâmetro (*Configurações → Parâmetros*). A regra também é aplicada no banco de dados.
- **Limite de aprovação** (*Configurações → Parâmetros*, `financeiro.limite_aprovacao_delegada`): acima do valor, só a Oficial aprova. Padrão: desativado.
- **Mensalidades:** em *Contratos → Lançar despesas fixas do mês*, uma vez por mês (não duplica). Elas seguem para aprovação.
- **Despesas fixas mensais sem contrato** (*Contratos → Despesas fixas mensais*): assinaturas, tributos, folha, benefícios. Cada item tem valor, dia de vencimento, categoria, centro de custo e tipo do Asgard; pode ser alterado, desativado (se já gerou lançamentos) ou excluído. Entram no mesmo *Lançar despesas fixas do mês*, já com o tipo do Asgard. Valores que variam (energia, encargos) são estimativas: ajuste a solicitação antes de aprovar. Itens sem valor não são lançados até o valor ser informado.
- **Carga inicial:** em *Importar de planilha*, envie o livro de um mês já fechado no formato do Asgard (ex.: setembro). Cada linha vira uma despesa fixa (dia tirado da data, valor, tipo); a categoria é sugerida pelo tipo; linhas iguais às já cadastradas são ignoradas. Depois, revise a lista e exclua o que não se repete todo mês. **Salários:** os lançamentos de folha ficam visíveis a quem vê o centro de custo; use um centro de custo próprio (ex.: *PES — Pessoal*) se quiser restringir.
- **Pagamento:** anexe o comprovante e registre data, valor (igual ao aprovado) e forma. O registro é definitivo.
- **Receitas:** lançamento gerencial para o fluxo de caixa; correções por estorno.
- **Planilha para o Asgard** (*Relatórios → Gerar relatório XLS Asgard*): envie uma vez o modelo exportado do Asgard (a lista de tipos é lida da aba de configuração; reenvie se os tipos mudarem). Defina a **correspondência padrão** dos tipos por categoria e por fornecedor (a do fornecedor prevalece). Escolha o **mês de referência**: entram todas as despesas **pagas** no mês, uma linha por pagamento, na data do pagamento. Ajuste, se preciso, o tipo de uma despesa, o nº do documento fiscal e o nº da autorização prévia. Com todas as linhas com tipo, clique em **Gerar relatório XLS Asgard** e importe o arquivo no Asgard. A geração fica registrada na auditoria.
- **Central de Livros** (menu próprio): a Oficial preenche uma vez a *Identificação da serventia* (nome, CNS, comarca, município, titular). Permissões `livros.ver` (Oficial e Substituta), `livros.gerar` e `livros.retificar` (Oficial). PDFs definitivos e assinados ficam no banco, imutáveis (sem exclusão; retificação gera nova versão). Prazo exibido: `livros.prazo_dia_util` (padrão 5). O SGI não guarda certificado digital.
- O módulo é gerencial e não substitui a escrituração nem o Livro Diário Auxiliar.

## Fase 5a — qualidade e segurança da informação
- **Requisitos** (*Qualidade e segurança → Requisitos*): cadastre cada requisito a partir da fonte oficial (indique a norma/item consultado); defina responsável e periodicidade de revisão. Nada vem pré-carregado — os do ambiente de homologação são exemplos.
- **Auditorias:** planeje com um auditor líder de fora do setor auditado, importe os requisitos de uma área e/ou escreva as perguntas. Inicie, avalie cada item com evidência objetiva e conclua — a auditoria fica imutável e atualiza os requisitos.
- **Não conformidades:** o responsável registra a causa raiz e cria ações (viram tarefas); ao concluir, encaminha para verificação de eficácia, feita por outra pessoa.
- **Riscos:** probabilidade e impacto de 1 a 5, controles e risco residual; reavalie na periodicidade. Aceitar risco alto/crítico é decisão da Oficial.
- **Incidentes:** trate (contenção, causa raiz), registre a avaliação LGPD quando houver dados pessoais e encerre.
- **Ativos, backups e vulnerabilidades:** mantenha o inventário (inclua certificados digitais e licenças com validade), registre backups e testes de restauração e as vulnerabilidades. Ajuste os prazos em *Configurações* (chaves `seguranca.*`).

## Restrição à rede da serventia
*Configurações → Rede*: cadastre o **IP fixo** da internet do cartório (e o da conexão reserva), marque “Restringir o uso do sistema a estes endereços” e salve (pede o código do autenticador). A tela mostra o seu endereço atual — use-o estando no cartório.
- Fora da rede, o colaborador vê “Acesso permitido apenas na rede da serventia”; a tentativa fica registrada.
- **Sempre podem acessar de fora:** a Oficial; quem tem a permissão “Acesso externo” (por padrão, a Substituta — ajustável em *Usuários e permissões*); quem tiver **liberação temporária** (até 31 dias, com motivo); o **plantonista do RCPN** no horário do plantão (com folga configurável antes e depois).
- **Ponto:** com a opção marcada, a marcação só é aceita da rede da serventia — para todos.
- Celular no 4G conta como fora: dentro do cartório, use o Wi-Fi da serventia.
- **Endereço sem IP fixo:** se 2 ou mais pessoas forem recusadas a partir do mesmo endereço em 1 hora, a Oficial e quem administra as configurações recebem um aviso (prioridade alta, uma vez por dia por endereço) — sinal de que a internet do cartório mudou de endereço. Estando **no cartório**, abra *Configurações → Rede*, acrescente o endereço atual numa nova linha e salve; dias depois, remova o antigo. Marcações perdidas entram por pedido de correção.

## Fase 5b — treinamentos, avaliações, painel e automações
- **Treinamentos:** cadastre no *Catálogo* (público obrigatório, reciclagem, avaliação de aprendizagem — questões no formato `Pergunta | a | *correta | c`). Crie turmas (vão para a agenda) e encerre com a lista de presença. Valide certificados na aba *Validações*. Acompanhe a *Matriz de capacitação*.
- **Avaliações:** crie modelos (critérios `GRUPO | Critério | peso`), publique e configure a *Programação* (ex.: 30, 60 e 90 dias após a admissão; anual). Defina os prazos do período de experiência conforme o contrato — o sistema não altera contratos nem aplica efeitos.
- **Automações** (menu Administração): regras de aviso e criação de tarefas; use *Executar agora* para testar.
- **Painel:** cada pessoa personaliza em *Personalizar painel*.

## Fase 4c — agenda e integrações Google
- **Agenda** (menu): cadastre reuniões, prazos e treinamentos; marque “Avisar no Google Chat” quando quiser anunciar.
- **Integrações** (*Configurações → Integrações*): depois de configurar as credenciais (guia docs/23, Parte C), ative cada canal. Comece pela Agenda com plantões, marcos e eventos; ative férias somente após avaliação do encarregado de dados.
- **Erros:** a tela mostra os últimos erros; use *Reenviar mensagens com falha* depois de corrigir a configuração.
- **Agendamento:** rotina diária (`/api/cron/processar`) e, para e-mails rápidos, `?somente=integracoes` a cada 10 minutos.
