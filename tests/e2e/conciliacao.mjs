// Ponta a ponta da conciliação ampliada (seed recém-aplicado): a operadora lança 2 PIX; a Bárbara (Substituta fictícia)
// importa um extrato OFX em que um único crédito soma os dois e concilia a linha com os dois lançamentos.
// Uso: node tests/e2e/conciliacao.mjs [baseUrl]
import { chromium } from 'playwright-core';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const BASE = process.argv[2] ?? 'http://localhost:3000';
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`); };
const browser = await chromium.launch();
const today = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);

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

try {
  const gabi = await login('Gabriela');
  await gabi.goto(`${BASE}/caixa`);
  await gabi.click('button:has-text("Abrir caixa")');
  await gabi.waitForSelector('h2:has-text("Novo lançamento")', { timeout: 15000 });
  for (const [p, v] of [['7001', '100,00'], ['7002', '230,00']]) {
    await gabi.selectOption('#ce-m', 'PIX'); await gabi.fill('#ce-p', p); await gabi.fill('#ce-a', v);
    await gabi.click('button:has-text("Lançar")');
    await gabi.waitForSelector(`td:has-text("${p}")`, { timeout: 15000 });
  }
  check('Operadora lançou dois PIX', true);

  const bia = await login('Beatriz');
  const dir = mkdtempSync(path.join(tmpdir(), 'conc-'));
  const ymd = today.replace(/-/g, '');
  const file = path.join(dir, 'extrato.ofx');
  writeFileSync(file, `<OFX><STMTTRN><DTPOSTED>${ymd}<TRNAMT>330.00<FITID>e2e1<MEMO>CREDITO PIX DIA</STMTTRN><STMTTRN><DTPOSTED>${ymd}<TRNAMT>-9.90<FITID>e2e2<MEMO>TARIFA PACOTE</STMTTRN></OFX>`);
  await bia.goto(`${BASE}/caixa?aba=conciliacao&mes=${today.slice(0, 7)}`);
  await bia.selectOption('#ci-s', 'BANCO');
  await bia.setInputFiles('#ci-f', file);
  await bia.click('button:has-text("Importar e conciliar")');
  await bia.waitForSelector('text=linha(s) lida(s)', { timeout: 15000 });
  await bia.click('a:has-text("extrato.ofx")');
  await bia.waitForURL(/extrato=/);
  check('Crédito que soma dois PIX fica "Não conciliada" na automática', await bia.locator('tr:has-text("CREDITO PIX DIA") .tag:has-text("Não conciliada")').isVisible());
  await bia.locator('tr:has-text("CREDITO PIX DIA") a:has-text("Conciliar")').click();
  await bia.waitForSelector('h2:has-text("Conciliar a linha")', { timeout: 15000 });
  await bia.locator('label.check', { hasText: 'R$ 100,00' }).locator('input').check();
  await bia.locator('label.check', { hasText: 'R$ 230,00' }).locator('input').check();
  await bia.click('#conciliar button:has-text("Conciliar")');
  await bia.waitForLoadState('networkidle');
  await bia.waitForTimeout(1500);
  await bia.goto(bia.url().replace(/&linha=[^&#]*/, '').replace(/#.*/, ''));
  const cellTxt = await bia.locator('tr:has-text("CREDITO PIX DIA") td').nth(3).textContent();
  check('Uma linha conciliada com dois lançamentos', (cellTxt.match(/Caixa ·/g) ?? []).length === 2, cellTxt);
  const tar = bia.locator('tr', { hasText: 'TARIFA PACOTE' });
  await tar.locator('summary:has-text("A identificar / justificar")').click();
  await tar.locator('select[name=status]').selectOption('JUSTIFICADA');
  await tar.locator('input[name=note]').fill('Tarifa do pacote (lançar como despesa)');
  await tar.locator('button:has-text("Salvar")').click();
  await bia.waitForSelector('tr:has-text("TARIFA PACOTE") .tag:has-text("Justificada")', { timeout: 15000 });
  check('Débito sem lançamento justificado com observação', true);
} catch (e) {
  check('Execução sem exceções', false, String(e).slice(0, 300));
} finally {
  await browser.close();
}
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} verificações aprovadas.`);
process.exitCode = failed ? 1 : 0;
