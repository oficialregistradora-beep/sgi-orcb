// Extrai a lista de categorias da aba "Configuracao" do modelo de despesas do Asgard (uma por linha).
// Uso: node --experimental-strip-types scripts/asgard-config.ts <modelo.xls> > docs/plano-de-contas/asgard-configuracao.txt
import { readFileSync } from 'node:fs';
import { cellTexts, readZip, sheets } from '../src/server/xlsx.ts';

const entries = readZip(readFileSync(process.argv[2]!));
const conf = sheets(entries).find((s) => /config/i.test(s.name));
if (!conf) throw new Error('Aba de configuração não encontrada.');
const cells = cellTexts(entries, conf.path);
const rows = [...cells.entries()].filter(([k]) => /^A\d+$/.test(k)).sort((a, b) => Number(a[0].slice(1)) - Number(b[0].slice(1)));
for (const [, v] of rows) console.log(v);
