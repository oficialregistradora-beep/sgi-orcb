// Ponta a ponta do depósito prévio (seed recém-aplicado): registro, conversão, repasse com rubrica, estorno,
// encerramento do protocolo, restituição, livro do mês e relatório de saldos. Uso: node tests/e2e/deposito-previo.mjs [baseUrl]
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
async function mov(page, kind, amount, extra = async () => {}) {
  await page.selectOption('#mv-k', kind);
  await page.fill('#mv-v', amount);
  await extra();
  await page.click('button:has-text("Registrar")');
  await page.getByText('Movimentação registrada').or(page.getByText('Baixado (saldo zero)')).first().waitFor({ timeout: 15000 });
  await page.reload();
}

try {
  const bia = await login('Beatriz');
  check('Menu "Depósito prévio" para a Substituta', await bia.locator('nav a:has-text("Depósito prévio")').isVisible());
  await bia.goto(`${BASE}/deposito-previo?aba=novo`);
  await bia.selectOption('#dp-e', 'RI');
  await bia.fill('#dp-p', 'E2E-9001');
  await bia.fill('#dp-n', 'Interessado Fictício E2E');
  await bia.fill('#dp-v', '2.000,00');
  await bia.selectOption('#dp-m', 'PIX');
  await bia.fill('#dp-b', 'Banco Fictício ag 1 cc 2 titular Fictício');
  await bia.click('button:has-text("Registrar depósito")');
  await bia.waitForURL(/\/deposito-previo\/[0-9a-f-]+$/, { timeout: 15000 });
  check('Depósito registrado com número DP-AAAA-NNNNNN', /DP-\d{4}-\d{6}/.test(await bia.locator('h1').textContent()));
  await mov(bia, 'CONVERSAO', '1.200,00');
  await mov(bia, 'REPASSE', '300,00', async () => { await bia.selectOption('#mv-c', { label: 'Repasse ao juiz de paz' }); });
  check('Saldo após conversão e repasse: R$ 500,00', await bia.locator('text=R$ 500,00').first().isVisible());
  await mov(bia, 'POSTAGEM', '10,00');
  const row = bia.locator('tr', { hasText: 'Postagem' });
  await row.locator('summary:has-text("Estornar")').click();
  await row.locator('input[name=reason]').fill('Lançado errado (E2E)');
  await row.locator('button.btn-danger:has-text("Estornar")').click();
  await bia.waitForSelector('.tag:has-text("estornada")', { timeout: 15000 });
  await bia.reload();
  check('Estorno devolve o saldo', await bia.locator('text=R$ 500,00').first().isVisible() && await bia.locator('.tag:has-text("estornada")').isVisible());
  await bia.click('button:has-text("Encerrar protocolo")');
  await bia.waitForSelector('text=Restituição pendente', { timeout: 15000 });
  await bia.reload();
  check('Encerramento abre o prazo de restituição', await bia.locator('text=Restituição pendente').first().isVisible());
  await mov(bia, 'RESTITUICAO', '500,00', async () => { await bia.fill('#mv-r', 'PIX E2E (fictício)'); });
  check('Restituição baixa o saldo', await bia.locator('text=Baixado (saldo zero)').first().isVisible());
  await bia.goto(`${BASE}/deposito-previo?aba=livro&esp=RI`);
  check('Livro do mês com conversão, repasse e restituição', await bia.locator('td:has-text("Conversão em emolumentos")').first().isVisible()
    && await bia.locator('td:has-text("Repasse (art. 244) — Repasse ao juiz de paz")').first().isVisible() && await bia.locator('td:has-text("Restituição ao usuário")').first().isVisible());
  const csv = await bia.request.get(`${BASE}/api/v1/deposito-previo/livro?mes=${new Date().toISOString().slice(0, 7)}`);
  check('Livro exportado em CSV', csv.status() === 200 && (await csv.text()).includes('Livro de Controle de Depósito Prévio'));
  await bia.goto(`${BASE}/deposito-previo?aba=relatorios`);
  check('Relatório de saldos e restituições', await bia.locator('h2:has-text("Envelhecimento dos saldos")').isVisible());
  const diego = await login('Diego');
  check('Colaborador sem permissão não vê o menu', !(await diego.locator('nav a:has-text("Depósito prévio")').count()));
} catch (e) {
  check('Execução sem exceções', false, String(e).slice(0, 300));
} finally {
  await browser.close();
}
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} verificações aprovadas.`);
process.exitCode = failed ? 1 : 0;
