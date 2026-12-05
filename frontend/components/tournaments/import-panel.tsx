'use client'

import { useState } from 'react'
import { parseSpreadsheet, type ImportParse } from '@/lib/importPlayers'
import { api } from '@/lib/tournaments'

const BATCH = 15

/** Upload or paste the registration sheet; players are registered in order, and the bracket is generated afterwards as usual. */
export function ImportPanel({ tournamentId, started, onDone }: { tournamentId: string; started: boolean; onDone: () => Promise<void> | void }) {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [parsed, setParsed] = useState<ImportParse | null>(null)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState('')
  const [result, setResult] = useState<{ added: number; waitlist: number; notes: { name: string; note: string }[]; failed: { name: string; reason: string }[] } | null>(null)
  const [error, setError] = useState<string | null>(null)

  const read = (t: string) => { setText(t); setResult(null); setError(null); setParsed(t.trim() ? parseSpreadsheet(t) : null) }

  const run = async () => {
    if (!parsed?.rows.length) return
    setBusy(true); setError(null); setResult(null)
    const total = { added: 0, waitlist: 0, notes: [] as { name: string; note: string }[], failed: [] as { name: string; reason: string }[] }
    try {
      for (let i = 0; i < parsed.rows.length; i += BATCH) {
        setProgress(`Registering ${Math.min(i + BATCH, parsed.rows.length)} of ${parsed.rows.length}…`)
        const r = await api.importPlayers(tournamentId, { players: parsed.rows.slice(i, i + BATCH).map(({ name, phone, email, paid }) => ({ name, phone, ...(email ? { email } : {}), paid })), ...(started ? { to_waitlist: true } : {}) })
        total.added += r.added.length
        total.waitlist += r.added.filter((x) => x.status === 'waitlist').length
        r.added.forEach((x) => x.note && total.notes.push({ name: x.name, note: x.note }))
        total.failed.push(...r.failed)
      }
      setResult(total)
      setText(''); setParsed(null)
      await onDone()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false); setProgress('')
    }
  }

  return (
    <div className="mb-4 rounded-lg bg-gray-900 p-4">
      <button type="button" className="text-sm font-semibold text-cyan-300" onClick={() => setOpen(!open)}>{open ? '▾' : '▸'} Import players from a spreadsheet</button>
      {open && (
        <div className="mt-3 space-y-3 text-sm">
          <p className="text-gray-400">In Google Sheets use File → Download → CSV, then choose the file here, or copy the rows (with the header row) and paste them below. The name and WhatsApp/phone columns are found automatically. A filled payment column marks the player as paid. No WhatsApp messages are sent.{started ? ' The bracket already exists, so everyone goes to the waitlist.' : ''}</p>
          <input type="file" accept=".csv,.tsv,.txt,text/csv" className="text-gray-300" onChange={async (e) => { const f = e.target.files?.[0]; if (f) read(await f.text()) }} />
          <textarea className="h-28 w-full rounded border border-gray-600 bg-gray-800 p-2 font-mono text-xs" placeholder="…or paste rows here" value={text} onChange={(e) => read(e.target.value)} />
          {parsed && (
            <div className="rounded bg-black/30 p-3">
              <div className="text-gray-300">Columns used: name = <b>{parsed.columns.name ?? 'not found'}</b>, phone = <b>{parsed.columns.phone ?? 'not found'}</b>{parsed.columns.payment ? <>, payment = <b>{parsed.columns.payment}</b></> : null}</div>
              <div className="mt-1 text-green-300">{parsed.rows.length} players will be registered</div>
              {parsed.skipped.length > 0 && <details className="mt-1 text-yellow-300"><summary>{parsed.skipped.length} rows without a name skipped</summary><ul className="ml-4 list-disc text-xs">{parsed.skipped.map((s) => <li key={s.line}>Row {s.line}: {s.reason}</li>)}</ul></details>}
              <ul className="mt-2 max-h-32 overflow-y-auto text-xs text-gray-400">{parsed.rows.slice(0, 200).map((r) => <li key={r.line}>{r.name} · {r.phone || 'no phone'}{r.paid ? ' · paid' : ''}</li>)}</ul>
            </div>
          )}
          <button disabled={busy || !parsed?.rows.length} className="rounded bg-green-600 px-4 py-2 font-semibold text-white disabled:opacity-50" onClick={run}>{busy ? progress || 'Registering…' : `Register ${parsed?.rows.length ?? 0} players`}</button>
          {error && <p className="text-red-400">{error}</p>}
          {result && (
            <div className="rounded border border-green-600 p-3 text-green-300">
              Registered {result.added - result.waitlist}{result.waitlist ? `, waitlist ${result.waitlist}` : ''}. {result.failed.length ? `${result.failed.length} not added:` : 'Now generate the bracket to get the fixtures.'}
              {result.notes.length > 0 && <ul className="ml-4 mt-1 list-disc text-xs text-yellow-300">{result.notes.map((n, i) => <li key={i}>{n.name}: {n.note}</li>)}</ul>}
              {result.failed.length > 0 && <ul className="ml-4 list-disc text-xs text-yellow-300">{result.failed.map((f, i) => <li key={i}>{f.name}: {f.reason}</li>)}</ul>}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
