/** Turns a pasted / uploaded spreadsheet (CSV or tab-separated, e.g. a Google Forms sheet) into player rows. */

export interface ImportRow { name: string; phone: string; email?: string; paid: boolean; line: number }
export interface ImportParse { rows: ImportRow[]; skipped: { line: number; reason: string }[]; columns: { name: string | null; phone: string | null; email: string | null; payment: string | null } }

/** Splits text into cells, handling quotes and a comma or tab separator. */
export function parseTable(text: string): string[][] {
  const first = text.split(/\r?\n/, 1)[0] ?? ''
  const sep = first.includes('\t') ? '\t' : ','
  const out: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  const s = text.replace(/^﻿/, '')
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i++ } else if (c === '"') { quoted = false } else { cell += c }
    } else if (c === '"') quoted = true
    else if (c === sep) { row.push(cell); cell = '' }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++
      row.push(cell); cell = ''
      if (row.some((x) => x.trim() !== '')) out.push(row)
      row = []
    } else cell += c
  }
  row.push(cell)
  if (row.some((x) => x.trim() !== '')) out.push(row)
  return out
}

const norm = (h: string) => h.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

function pickColumn(headers: string[], test: (h: string) => boolean, avoid: (h: string) => boolean = () => false): number {
  return headers.findIndex((h) => test(h) && !avoid(h))
}

export function parseSpreadsheet(text: string): ImportParse {
  const table = parseTable(text)
  const empty = { name: null, phone: null, email: null, payment: null }
  if (table.length < 2) return { rows: [], skipped: [], columns: empty }
  const headers = table[0].map(norm)
  const nameI = pickColumn(headers, (h) => h.includes('name'), (h) => /payment|screenshot|upload/.test(h))
  const waI = pickColumn(headers, (h) => /whatsapp/.test(h))
  const phoneI = pickColumn(headers, (h) => /phone|mobile|contact/.test(h), (h) => /whatsapp/.test(h))
  const emailI = pickColumn(headers, (h) => /e ?mail/.test(h))
  const payI = pickColumn(headers, (h) => /utr|transaction|gpay|payment mode|paid/.test(h), (h) => /screenshot|upload/.test(h))
  const rows: ImportRow[] = []
  const skipped: ImportParse['skipped'] = []
  const seen = new Set<string>()
  table.slice(1).forEach((cells, idx) => {
    const line = idx + 2
    const get = (i: number) => (i >= 0 ? (cells[i] ?? '').trim() : '')
    const name = get(nameI).replace(/\s+/g, ' ')
    const digits = (v: string) => v.replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '')
    const phone = [get(waI), get(phoneI)].map(digits).find((d) => /^[6-9]\d{9}$/.test(d)) ?? ''
    if (!name) return void skipped.push({ line, reason: 'No name' })
    if (!phone) return void skipped.push({ line, reason: `${name}: no valid 10-digit phone number` })
    if (seen.has(phone)) return void skipped.push({ line, reason: `${name}: phone number already in this file` })
    seen.add(phone)
    const email = get(emailI)
    rows.push({ name, phone, ...(email.includes('@') ? { email } : {}), paid: get(payI) !== '', line })
  })
  const label = (i: number) => (i >= 0 ? table[0][i].trim() : null)
  return { rows, skipped, columns: { name: label(nameI), phone: label(waI >= 0 ? waI : phoneI), email: label(emailI), payment: label(payI) } }
}
