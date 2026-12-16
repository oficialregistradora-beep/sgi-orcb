// Ponta a ponta da Central de Livros (seed recém-aplicado): identificação da serventia, PDF preliminar, definitivo,
// importação do assinado (assinatura simulada por atualização incremental), apresentação, retificação, ZIP e fechamento.
// Uso: node tests/e2e/livros.mjs [baseUrl]
import { chromium } from 'playwright-core';

const BASE = process.argv[2] ?? 'http://localhost:3000';
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`); };
const browser = await chromium.launch();

async function login(who) {
  const page = await (await browser.newContext()).newPage();
  await page.goto(`${BASE}/login`);
  await page.selectOption('#userId', await page.locator('#userId option', { hasText: who }).first().getAttribute('value'));
  await page.click('text=Entrar como usuário de teste');
  await page.waitForURL(/\/mfa/);
  await page.fill('#code', (await page.locator('.alert-warn strong.mono').textContent()).trim());
  await page.click('button[type=submit]');
  await page.waitForURL(/\/painel/);
  page.on('dialog', (d) => d.accept());
  return page;
}
const d = new Date();
const prev = d.getMonth() === 0 ? `${d.getFullYear() - 1}-12` : `${d.getFullYear()}-${String(d.getMonth()).padStart(2, '0')}`;
const card = (page) => page.locator('[data-book="REGISTROS_FINANCEIROS-C"]');

try {
  const hel = await login('Helena');
  check('Menu "Central de Livros" para a Oficial', await hel.locator('nav a:has-text("Central de Livros")').isVisible());
  await hel.goto(`${BASE}/livros?mes=${prev}`);
  check('Aviso de identificação incompleta', await hel.locator('text=identificação da serventia').first().isVisible());
  check('Sem identificação, não há botão de definitivo', !(await card(hel).locator('button:has-text("Gerar PDF definitivo")').count()));
  const pre = await hel.request.get(`${BASE}/api/v1/livros/preliminar?tipo=REGISTROS_FINANCEIROS&mes=${prev}`);
  const preBytes = await pre.body();
  check('PDF preliminar baixa', pre.ok() && preBytes.subarray(0, 5).toString() === '%PDF-' && /PRELIMINAR_/.test(pre.headers()['content-disposition'] ?? ''));

  await hel.goto(`${BASE}/livros?aba=identificacao&mes=${prev}`);
  await hel.fill('#in-n', 'Ofício de Registros Fictício E2E');
  await hel.fill('#in-c', '12.345-6');
  await hel.fill('#in-co', 'Comarca Fictícia');
  await hel.fill('#in-m', 'Cidade Fictícia/SC');
  await hel.fill('#in-t', 'Titular Fictícia');
  await hel.click('button:has-text("Salvar identificação")');
  await hel.getByText('Identificação da serventia salva').waitFor({ timeout: 15000 });
  check('Identificação salva pela Oficial', true);

  await hel.goto(`${BASE}/livros?mes=${prev}`);
  check('LDARD bloqueado até a importação das receitas', await hel.locator('[data-book="LDARD-C"]').locator('text=Pendência impeditiva').first().isVisible()
    && !(await hel.locator('[data-book="LDARD-C"] button:has-text("Gerar PDF definitivo")').count()));
  check('Um só Livro de Controle de Depósito Prévio', (await hel.locator('[data-book^="DEPOSITO_PREVIO"]').count()) === 1);
  check('Importar PDF assinado aparece desativado antes do definitivo', await card(hel).locator('button:has-text("Importar PDF assinado")').isDisabled());
  check('Diário Resumido identificado como relatório gerencial', await hel.locator('[data-book="DIARIO_RESUMIDO-C"] .tag:has-text("Relatório gerencial")').isVisible());
  check('Livro de Visitas e Correições como indicação de situação', await hel.locator('[data-book="VISITAS"]').isVisible());
  await card(hel).locator('input[name=bookNumber]').fill('1');
  await card(hel).locator('button:has-text("Gerar PDF definitivo")').click();
  await card(hel).locator('text=Aguardando assinatura').waitFor({ timeout: 20000 });
  check('Definitivo gerado (aguardando assinatura)', true);
  const href = await card(hel).locator('a:has-text("Baixar definitivo")').getAttribute('href');
  const dres = await hel.request.get(`${BASE}${href}`);
  const orig = await dres.body();
  check('Definitivo baixa com nome padronizado', /LIVRO_REGISTROS_FINANCEIROS_\d{4}_\d{2}_CONSOLIDADO_V01\.pdf/.test(dres.headers()['content-disposition'] ?? ''));

  const signed = Buffer.concat([orig, Buffer.from('\n99 0 obj\n<< /Type /Sig /ByteRange [0 1 2 3] /Contents <3082AB> >>\nendobj\n%%EOF\n', 'latin1')]);
  await card(hel).locator('summary:has-text("Importar PDF assinado")').click();
  await card(hel).locator('input[name=file]').setInputFiles({ name: 'assinado.pdf', mimeType: 'application/pdf', buffer: signed });
  await card(hel).locator('input[name=signer]').fill('Titular Fictícia');
  await card(hel).locator('button:has-text("Importar assinado")').click();
  await card(hel).locator('.tag:has-text("Assinado")').waitFor({ timeout: 20000 });
  check('PDF assinado importado', true);
  const sres = await hel.request.get(`${BASE}${href}?assinado=1`);
  check('Assinado baixa idêntico ao importado', Buffer.from(await sres.body()).equals(signed));

  await card(hel).locator('summary:has-text("Registrar apresentação")').click();
  await card(hel).locator('input[name=ref]').fill('Procedimento E2E (fictício)');
  await card(hel).locator('button:has-text("Registrar")').last().click();
  await card(hel).locator('.tag:has-text("Apresentado")').waitFor({ timeout: 20000 });
  check('Apresentação registrada', true);

  await card(hel).locator('summary:has-text("Retificar")').click();
  await card(hel).locator('input[name=reason]').fill('Retificação de teste E2E');
  await card(hel).locator('button:has-text("Gerar retificação")').click();
  await card(hel).locator('text=Versões substituídas').waitFor({ timeout: 20000 });
  check('Retificação gera V02 e preserva a V01', await card(hel).locator('a:has-text("Baixar definitivo (V02)")').isVisible());

  const zip = await hel.request.get(`${BASE}/api/v1/livros/zip?mes=${prev}`);
  check('ZIP do mês', zip.ok() && (await zip.body()).subarray(0, 2).toString() === 'PK');

  await hel.goto(`${BASE}/livros?aba=fechamento&mes=${prev}`);
  check('Fechamento do mês com os itens calculados', (await hel.locator('tr[data-item]').count()) === 11);

  await hel.goto(`${BASE}/livros?aba=conciliacao&mes=${prev}`);
  check('Conciliação LDARD × Livro Caixa (todas as despesas pagas do mês)', await hel.locator('h2:has-text("Despesas pagas do mês")').isVisible());
  await hel.goto(`${BASE}/financeiro?aba=plano&sub=reclassificar&todas=1`);
  check('Tela de reclassificação de despesas', await hel.locator('h2:has-text("Despesas")').first().isVisible());
  const boxes = hel.locator('input[name=expenseId]');
  if (await boxes.count()) {
    await boxes.first().check();
    await hel.selectOption('#rc-cat', { label: 'Material de expediente' });
    await hel.click('button:has-text("Reclassificar as selecionadas")');
    await hel.getByText('reclassificada(s)').first().waitFor({ timeout: 15000 });
    check('Reclassificação em lote registrada', true);
  } else check('Reclassificação em lote registrada (sem despesas no seed)', true);

  const bia = await login('Beatriz');
  await bia.goto(`${BASE}/livros?mes=${prev}`);
  check('Substituta consulta, mas não gera nem retifica', await card(bia).isVisible() && !(await bia.locator('summary:has-text("Retificar")').count())
    && !(await bia.locator('button:has-text("Gerar PDF definitivo")').count()));
  const diego = await login('Diego');
  check('Colaborador sem permissão não vê o menu', !(await diego.locator('nav a:has-text("Central de Livros")').count()));
  const r = await diego.request.get(`${BASE}/api/v1/livros/zip?mes=${prev}`);
  check('Colaborador não baixa livros', r.status() === 403);
} catch (e) {
  check('Execução sem exceções', false, String(e).slice(0, 300));
} finally {
  await browser.close();
}
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} verificações aprovadas.`);
process.exitCode = failed ? 1 : 0;
