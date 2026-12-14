// Ponta a ponta do plano de contas (seed recém-aplicado): rubricas por Categoria Pai, pendências, edição com
// justificativa e histórico, exportação do plano e seletor agrupado na solicitação de despesa.
// Uso: node tests/e2e/plano-de-contas.mjs [baseUrl]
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
  return page;
}

try {
  const of = await login('Helena');
  await of.goto(`${BASE}/financeiro?aba=plano`);
  check('Aba Plano de contas com as rubricas', await of.locator('td:has-text("Salários")').first().isVisible() && await of.locator('text=Despesas de Funcionamento').first().isVisible());
  const count = await of.locator('.card-head p:has-text("rubrica(s)")').textContent();
  check('Plano completo carregado', /2\d\d rubrica/.test(count ?? ''), count ?? '');
  await of.goto(`${BASE}/financeiro?aba=plano&pend=1`);
  check('Filtro de pendências (validação jurídica e tributária)', await of.locator('text=Validação jurídica e tributária pendente').first().isVisible());
  await of.click('tr:has-text("Vale-alimentação") a:has-text("Editar")');
  await of.waitForURL(/rubrica=/);
  await of.check('input[name=reviewed]');
  await of.fill('#pc-re', 'Conferido com o contador (teste E2E)');
  await of.click('button:has-text("Salvar alteração")');
  await of.waitForSelector('text=Conferido com o contador (teste E2E)', { timeout: 15000 });
  check('Alteração com justificativa vai para o histórico', true);
  const csv = await of.request.get(`${BASE}/api/v1/financeiro/plano-de-contas`);
  check('Exportação integral do plano (CSV)', csv.status() === 200 && (await csv.text()).includes('Categoria CNJ'));
  await of.goto(`${BASE}/financeiro?aba=nova`);
  check('Solicitação de despesa: rubricas agrupadas por Categoria Pai, sem pré-seleção',
    (await of.locator('#ex-c optgroup[label="01 — Pessoal e encargos"]').count()) === 1 && (await of.inputValue('#ex-c')) === '');
  await of.goto(`${BASE}/financeiro?aba=relatorios&sub=asgard`);
  check('Tela da planilha do Asgard com prévia', await of.locator('h2:has-text("Prévia da planilha de despesas — Asgard")').count() > 0 || await of.locator('text=Nenhum modelo enviado').isVisible());
} catch (e) {
  check('Execução sem exceções', false, String(e).slice(0, 300));
} finally {
  await browser.close();
}
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} verificações aprovadas.`);
process.exitCode = failed ? 1 : 0;
