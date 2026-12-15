import { PDFDocument, StandardFonts, degrees, rgb, type PDFFont, type PDFPage } from 'pdf-lib';

// Gerador de livros em PDF (A4, retrato ou paisagem): cabeçalho institucional em todas as páginas, termo de abertura,
// tabela com cabeçalho repetido, quebras automáticas de linha e de página, totais, termo de encerramento, rodapé com
// "Página X de Y", versão, data de geração e código de integridade. Texto pesquisável (fontes padrão do PDF).
// Preliminar: marca d'água "DOCUMENTO PRELIMINAR — NÃO UTILIZAR PARA PRESTAÇÃO DE CONTAS".

export type Institution = { nome: string; cns: string; comarca: string; municipio: string; titular: string; cargo: string };
export type BookColumn = { key: string; title: string; width: number; align?: 'left' | 'right' | 'center' };
export type BookRow = { cells: Record<string, string>; kind?: 'normal' | 'subtotal' | 'total' | 'section' };
export type BookSpec = {
  title: string;                // denominação oficial do livro
  period: string;               // ex.: "Dezembro de 2026"
  scope: string;                // ex.: "Consolidado" ou "Registro de Imóveis"
  bookNumber?: string | null;
  orientation: 'portrait' | 'landscape';
  columns: BookColumn[];        // larguras relativas (proporcionais)
  rows: BookRow[];
  institution: Institution;
  opening: string;              // texto do termo de abertura
  closing: (pages: number) => string;   // texto do termo de encerramento (recebe o total de páginas)
  version: number;
  generatedAt: Date;
  integrity: string;            // sha256 dos dados escriturados
  preliminary: boolean;
  notes?: string[];             // observações ao fim da tabela (ex.: pendências do preliminar)
};

const A4: [number, number] = [595.28, 841.89];
const M = 36;            // margem
const FS = 7.5;          // fonte da tabela
const LH = 9.5;          // altura de linha da tabela

/** Remove caracteres que as fontes padrão do PDF não codificam (o texto continua legível). */
function sanitizer(font: PDFFont) {
  const ok = new Map<string, boolean>();
  const replace: Record<string, string> = { '−': '-', '→': '->', '×': 'x', '≥': '>=', '≤': '<=', ' ': ' ', '\t': ' ' };
  return (s: string) => [...(s ?? '')].map((ch) => {
    if (replace[ch]) return replace[ch];
    if (!ok.has(ch)) { try { font.encodeText(ch); ok.set(ch, true); } catch { ok.set(ch, false); } }
    return ok.get(ch) ? ch : '?';
  }).join('');
}

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      if (!word) continue;
      const tryLine = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(tryLine, size) <= width) { line = tryLine; continue; }
      if (line) out.push(line);
      // palavra maior que a coluna: quebra por caractere
      let w = word;
      while (font.widthOfTextAtSize(w, size) > width && w.length > 1) {
        let n = w.length;
        while (n > 1 && font.widthOfTextAtSize(w.slice(0, n), size) > width) n--;
        out.push(w.slice(0, n));
        w = w.slice(n);
      }
      line = w;
    }
    out.push(line);
  }
  return out.length ? out : [''];
}

const fmtDateTime = (d: Date) => d.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

export async function renderBook(spec: BookSpec): Promise<{ bytes: Uint8Array; pages: number }> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const clean = sanitizer(font);
  const [W, H] = spec.orientation === 'landscape' ? [A4[1], A4[0]] : A4;
  const inner = W - 2 * M;
  const totalWeight = spec.columns.reduce((a, c) => a + c.width, 0);
  const cols = spec.columns.map((c) => ({ ...c, w: (c.width / totalWeight) * inner }));
  const inst = spec.institution;

  const header = (page: PDFPage): number => {
    let y = H - M;
    page.drawText(clean('REPÚBLICA FEDERATIVA DO BRASIL · ESTADO DE SANTA CATARINA'), { x: M, y, size: 7, font: bold });
    y -= 10;
    page.drawText(clean(`${inst.nome || '(nome da serventia não informado)'} · CNS ${inst.cns || '—'} · Comarca de ${inst.comarca || '—'} · ${inst.municipio || '—'}`), { x: M, y, size: 7, font });
    y -= 14;
    page.drawText(clean(spec.title.toUpperCase()), { x: M, y, size: 10, font: bold });
    const right = clean(`${spec.period} · ${spec.scope}${spec.bookNumber ? ` · Livro nº ${spec.bookNumber}` : ''}`);
    page.drawText(right, { x: W - M - font.widthOfTextAtSize(right, 8), y, size: 8, font });
    y -= 6;
    page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.6, color: rgb(0.3, 0.3, 0.3) });
    return y - 10;
  };

  const term = (title: string, text: string) => {
    const page = doc.addPage([W, H]);
    let y = header(page) - 60;
    const tw = bold.widthOfTextAtSize(title, 14);
    page.drawText(title, { x: (W - tw) / 2, y, size: 14, font: bold });
    y -= 36;
    for (const line of wrap(clean(text), font, 11, inner - 60)) { page.drawText(line, { x: M + 30, y, size: 11, font }); y -= 16; }
    y -= 60;
    const sig = clean(`${inst.titular || '__________________________________'}`);
    page.drawLine({ start: { x: W / 2 - 130, y }, end: { x: W / 2 + 130, y }, thickness: 0.5 });
    page.drawText(sig, { x: (W - font.widthOfTextAtSize(sig, 10)) / 2, y: y - 14, size: 10, font });
    const cargo = clean(inst.cargo || 'Oficial Registradora');
    page.drawText(cargo, { x: (W - font.widthOfTextAtSize(cargo, 9)) / 2, y: y - 27, size: 9, font });
    const note = clean('Assinatura digital ICP-Brasil aposta ao arquivo eletrônico, conforme a norma aplicável.');
    page.drawText(note, { x: (W - font.widthOfTextAtSize(note, 8)) / 2, y: y - 46, size: 8, font, color: rgb(0.35, 0.35, 0.35) });
  };

  term('TERMO DE ABERTURA', spec.opening);

  // Tabela
  let page = doc.addPage([W, H]);
  let y = header(page);
  const drawHead = () => {
    const heads = cols.map((c) => wrap(clean(c.title), bold, FS, c.w - 6));
    const hh = Math.max(...heads.map((l) => l.length)) * LH;
    page.drawRectangle({ x: M, y: y - hh - 3, width: inner, height: hh + 5, color: rgb(0.9, 0.9, 0.9) });
    let x = M;
    cols.forEach((c, i) => {
      heads[i]!.forEach((t, j) => {
        const tx = c.align === 'right' ? x + c.w - 3 - bold.widthOfTextAtSize(t, FS) : c.align === 'center' ? x + (c.w - bold.widthOfTextAtSize(t, FS)) / 2 : x + 3;
        page.drawText(t, { x: tx, y: y - LH + 1 - j * LH, size: FS, font: bold });
      });
      x += c.w;
    });
    y -= hh + 8;
  };
  drawHead();
  for (const row of spec.rows) {
    const f = row.kind === 'total' || row.kind === 'subtotal' || row.kind === 'section' ? bold : font;
    const lines = cols.map((c) => wrap(clean(row.cells[c.key] ?? ''), f, FS, c.w - 6));
    const h = Math.max(...lines.map((l) => l.length)) * LH + 2;
    if (y - h < M + 24) { page = doc.addPage([W, H]); y = header(page); drawHead(); }
    if (row.kind === 'total' || row.kind === 'subtotal') page.drawRectangle({ x: M, y: y - h + 6, width: inner, height: h, color: rgb(row.kind === 'total' ? 0.88 : 0.95, row.kind === 'total' ? 0.88 : 0.95, row.kind === 'total' ? 0.88 : 0.95) });
    let x = M;
    cols.forEach((c, i) => {
      lines[i]!.forEach((t, j) => {
        const tx = c.align === 'right' ? x + c.w - 3 - f.widthOfTextAtSize(t, FS) : c.align === 'center' ? x + (c.w - f.widthOfTextAtSize(t, FS)) / 2 : x + 3;
        page.drawText(t, { x: tx, y: y - j * LH, size: FS, font: f });
      });
      x += c.w;
    });
    y -= h;
    page.drawLine({ start: { x: M, y: y + 6 }, end: { x: W - M, y: y + 6 }, thickness: 0.2, color: rgb(0.75, 0.75, 0.75) });
  }
  if (!spec.rows.length) { page.drawText(clean('Nenhum lançamento no período.'), { x: M + 3, y, size: 9, font }); y -= 14; }
  for (const n of spec.notes ?? []) {
    for (const line of wrap(clean(n), font, 8, inner)) {
      if (y < M + 24) { page = doc.addPage([W, H]); y = header(page); }
      page.drawText(line, { x: M, y: y - 6, size: 8, font }); y -= 11;
    }
  }

  const pages = doc.getPageCount() + 1;
  term('TERMO DE ENCERRAMENTO', spec.closing(pages));

  // Rodapé e marca d'água em todas as páginas
  const all = doc.getPages();
  all.forEach((p, i) => {
    const foot = clean(`Página ${i + 1} de ${all.length} · Versão V${String(spec.version).padStart(2, '0')} · Gerado em ${fmtDateTime(spec.generatedAt)} pelo SGI · Código de integridade (SHA-256 dos lançamentos): ${spec.integrity}`);
    for (const [k, line] of wrap(foot, font, 6.5, inner).entries()) p.drawText(line, { x: M, y: M - 14 - k * 8, size: 6.5, font, color: rgb(0.3, 0.3, 0.3) });
    if (spec.preliminary) {
      const wm = clean('DOCUMENTO PRELIMINAR — NÃO UTILIZAR PARA PRESTAÇÃO DE CONTAS');
      const a = Math.PI / 7;
      const room = Math.min((W - 2 * M) / Math.cos(a), (H - 2 * M) / Math.sin(a)) * 0.9;
      const size = Math.min(30, room / bold.widthOfTextAtSize(wm, 1));
      p.drawText(wm, { x: W / 2 - bold.widthOfTextAtSize(wm, size) / 2 * Math.cos(Math.PI / 7), y: H / 2 - bold.widthOfTextAtSize(wm, size) / 2 * Math.sin(Math.PI / 7),
        size, font: bold, color: rgb(0.85, 0.2, 0.2), opacity: 0.18, rotate: degrees(180 / 7) });
    }
  });
  doc.setTitle(clean(`${spec.title} — ${spec.period} — ${spec.scope}`));
  doc.setSubject(clean(`${inst.nome} · CNS ${inst.cns}`));
  doc.setProducer('SGI — Sistema Integrado de Gestão');
  doc.setCreator('SGI');
  doc.setCreationDate(spec.generatedAt);
  doc.setModificationDate(spec.generatedAt);
  return { bytes: await doc.save({ useObjectStreams: false }), pages: all.length };
}
