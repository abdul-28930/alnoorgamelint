import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { ApiError, badRequest, notFound } from '../../http'
import { getSupabase } from '../../supabase'
import { normalizePhone } from '../../whatsapp/client'
import { fromIstString } from '../../time'
import {
  computeStandings, finalRanking, generateRoundRobin, goalsTable, generateSingleElimination, noShowOrder, roundName, shuffle, totalRounds, type GeneratedMatch,
} from '../../tournaments/engine'
import { mapRpcError } from '../bookings'
import { buildBracketPdf } from '../../bracketPdf'
import { planSchedule, type ScheduleSettings } from '../../tournaments/schedule'
import { generateSchedule, scheduleSettingsSchema } from './schedule'
import { buildEntrantsPdf } from '../../entrantsPdf'
import { notifyEntrants } from '../tournamentNotifications'

// ---- shared -------------------------------------------------------------------------------------

/** Database error codes (raised by sql/setup/08_tournaments.sql) -> status and message. */
export const TOURNAMENT_ERRORS: Record<string, [number, string]> = {
  TOURNAMENT_NOT_FOUND: [404, 'Tournament not found'],
  TOURNAMENT_COMPLETED: [400, 'This tournament is finished'],
  ALREADY_STARTED: [400, 'A match has already been played. Undo the results before changing the bracket'],
  ENTRANT_NOT_REPLACEABLE: [400, 'That player is not in the bracket any more'],
  NOT_ON_WAITLIST: [400, 'That player is no longer on the waitlist'],
  NOT_STARTED: [400, 'Generate the bracket first. Until then use Promote'],
  NO_MATCHES: [400, 'There are no matches to save'],
  INVALID_ENTRANT: [400, 'Every entrant must be registered or checked in'],
  MATCH_NOT_FOUND: [404, 'Match not found'],
  NOT_ACTIVE: [400, 'The tournament is not running'],
  BYE_MATCH: [400, 'A bye has no result'],
  ALREADY_COMPLETED: [400, 'This match already has a result. Undo it first'],
  MATCH_NOT_READY: [400, 'Both sides must be known before a result can be entered'],
  INVALID_SCORE: [400, 'Enter both scores, or neither'],
  INVALID_WINNER: [400, 'The winner must be one of the two entrants'],
  SCORE_MISMATCH: [400, 'The winner must have the higher score'],
  DRAW_NOT_ALLOWED: [400, 'A knockout match cannot end in a draw'],
  WINNER_REQUIRED: [400, 'Choose a winner or enter the scores'],
  NOT_COMPLETED: [400, 'This match has no result to undo'],
  NEXT_MATCH_STARTED: [400, 'The next match has already been played. Undo that result first'],
}

const fail = (msg: string, error: unknown) => {
  console.error(`${msg}:`, error)
  return new ApiError(500, msg)
}

/** A missing contact column means 17_tournament_walkin_contacts.sql has not been run; say so (staff screens only). */
const entrantWriteError = (msg: string, error: { message?: string }) =>
  /column|schema cache/i.test(error.message ?? '')
    ? new ApiError(503, 'The database is missing the player contact columns. Run sql/setup/17_tournament_walkin_contacts.sql in Supabase, then try again.')
    : fail(msg, error)

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`)

const uuid = z.guid()

/** <input type="datetime-local"> sends "2030-01-01T18:30" with no zone; the café's clock is IST. */
const instant = z
  .string()
  .trim()
  .transform((v, ctx) => {
    try {
      const hasZone = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(v)
      const d = hasZone ? new Date(v) : fromIstString(v.replace('T', ' '))
      if (Number.isNaN(d.getTime())) throw new Error('bad date')
      return d.toISOString()
    } catch {
      ctx.addIssue({ code: 'custom', message: 'Invalid date and time' })
      return z.NEVER
    }
  })

type Row = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const TERMINAL = ['withdrawn', 'disqualified']
const PLAYING = ['registered', 'checked_in']

export async function loadTournament(db: SupabaseClient, id: string): Promise<Row> {
  const { data, error } = await db.from('tournament_overview').select('*').eq('id', id).maybeSingle()
  if (error) throw fail('Failed to load the tournament', error)
  if (!data) throw notFound('Tournament not found')
  return data
}

const hasStarted = (t: Row) => t.started_at !== null || ['active', 'completed'].includes(t.status)

// ---- create / edit / status ---------------------------------------------------------------------

const settings = {
  name: z.string().trim().min(1).max(100),
  game: z.string().trim().min(1).max(100),
  platform: z.enum(['PC', 'PS5']),
  max_players: z.number().int().min(2).max(256),
  tournament_type: z.enum(['knockout', 'league']),
  team_size: z.number().int().min(1).max(10),
  best_of: z.union([z.literal(1), z.literal(3), z.literal(5), z.literal(7)]),
  third_place_match: z.boolean(),
  double_round_robin: z.boolean(),
  seeding: z.enum(['random', 'manual']),
  entry_fee: z.number().finite().min(0).max(1_000_000),
  prize_pool: z.number().finite().min(0).max(100_000_000),
  prize_details: z.string().trim().max(1000).nullable(),
  rules: z.string().trim().max(10000).nullable(),
  description: z.string().trim().max(2000).nullable(),
  banner_image: z.string().trim().max(500).nullable(),
  poster_image: z.string().trim().max(500).nullable(),
  starts_at: instant.nullable(),
  ends_at: instant.nullable(),
  registration_closes_at: instant.nullable(),
}

export const tournamentSchema = z.object({
  name: settings.name,
  game: settings.game,
  platform: settings.platform,
  max_players: settings.max_players,
  tournament_type: settings.tournament_type,
  team_size: settings.team_size.default(1),
  best_of: settings.best_of.default(1),
  third_place_match: settings.third_place_match.default(false),
  double_round_robin: settings.double_round_robin.default(false),
  seeding: settings.seeding.default('random'),
  entry_fee: settings.entry_fee.default(0),
  prize_pool: settings.prize_pool.default(0),
  prize_details: settings.prize_details.optional(),
  rules: settings.rules.optional(),
  description: settings.description.default(''),
  banner_image: settings.banner_image.default(''),
  poster_image: settings.poster_image.optional(),
  starts_at: settings.starts_at.optional(),
  ends_at: settings.ends_at.optional(),
  registration_closes_at: settings.registration_closes_at.optional(),
})
export type TournamentInput = z.infer<typeof tournamentSchema>

export const tournamentUpdateSchema = z.object(settings).partial()

export const tournamentStatusQuery = z.object({ status: z.enum(['draft', 'open', 'paused', 'active', 'completed']) })

export async function listTournaments(db: SupabaseClient = getSupabase()) {
  const { data, error } = await db.from('tournament_overview').select('*').order('created_at', { ascending: false })
  if (error) throw fail('Failed to load tournaments', error)
  return data ?? []
}

export async function createTournament(input: TournamentInput, db: SupabaseClient = getSupabase()) {
  const { data, error } = await db.from('tournaments').insert(input).select('id').single()
  if (error) throw fail('Failed to create tournament', error)
  return { message: 'Tournament created successfully', id: data.id as string }
}

/** Settings that decide how the bracket is built cannot change once it exists. */
const STRUCTURAL = ['tournament_type', 'team_size', 'best_of', 'third_place_match', 'double_round_robin', 'seeding', 'max_players'] as const

export async function updateTournament(id: string, input: z.infer<typeof tournamentUpdateSchema>, db: SupabaseClient = getSupabase()) {
  const t = await loadTournament(db, id)
  const changes = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined))
  if (Object.keys(changes).length === 0) throw badRequest('Nothing to update')

  if (hasStarted(t)) {
    const locked = STRUCTURAL.filter((k) => k in changes && changes[k] !== t[k])
    if (locked.length) throw badRequest(`Cannot change ${locked.join(', ')} after the bracket has been generated`)
  }
  if (typeof changes.max_players === 'number' && changes.max_players < t.registered_count) {
    throw badRequest(`${t.registered_count} entrants are already registered; remove some before lowering the limit`)
  }
  // the expected end has to come after the start (whichever of the two is being changed)
  const start = 'starts_at' in changes ? changes.starts_at : t.starts_at
  const end = 'ends_at' in changes ? changes.ends_at : t.ends_at
  if (start && end && new Date(end as string).getTime() <= new Date(start as string).getTime()) throw badRequest('The end time must be after the start time')

  const { data, error } = await db.from('tournaments').update(changes).eq('id', id).select('id').maybeSingle()
  if (error && 'ends_at' in changes && /ends_at|column|schema cache/i.test(error.message ?? '')) {
    throw new ApiError(503, 'The database is missing the end time column. Run sql/setup/22_tournament_end_time.sql in Supabase, then try again.')
  }
  if (error) throw fail('Failed to update the tournament', error)
  if (!data) throw notFound('Tournament not found')
  if (typeof changes.max_players === 'number') await promoteWaitlist(db, id)
  return { message: 'Tournament updated' }
}

/** Moves between "set up", "taking registrations", "paused" and (once a bracket exists) "running". Finishing happens by playing. */
const TRANSITIONS: Record<string, string[]> = {
  draft: ['open'],
  open: ['draft', 'paused'],
  paused: ['open', 'active'],
  active: ['paused'],
  completed: [],
}

export async function setTournamentStatus(id: string, status: string, db: SupabaseClient = getSupabase()) {
  const t = await loadTournament(db, id)
  if (t.status === status) return { message: `Tournament status updated to ${status}` }
  if (!TRANSITIONS[t.status]?.includes(status)) {
    throw badRequest(status === 'active' || status === 'completed'
      ? 'A tournament starts when the bracket is generated and finishes when its last match is played'
      : `A ${t.status} tournament cannot be set to ${status}`)
  }
  if (status === 'active' && !t.started_at) throw badRequest('Generate the bracket to start the tournament')
  if (status === 'open' && t.started_at) throw badRequest('Registration cannot reopen after the bracket has been generated')
  const { error } = await db.from('tournaments').update({ status }).eq('id', id)
  if (error) throw fail('Failed to update the tournament', error)
  if (status === 'open') await promoteWaitlist(db, id)
  return { message: `Tournament status updated to ${status}` }
}

export async function deleteTournament(id: string, db: SupabaseClient = getSupabase()) {
  const t = await loadTournament(db, id)
  if (t.status === 'active') throw badRequest('A running tournament cannot be deleted. Pause it first, or let it finish')
  const { error } = await db.from('tournaments').delete().eq('id', id)
  if (error) throw fail('Failed to delete the tournament', error)
  return { message: 'Tournament deleted' }
}

// ---- entrants -----------------------------------------------------------------------------------

const phoneField = z.string().trim().max(20)
const emailField = z.union([z.literal(''), z.string().trim().max(120).email('Enter a valid email address')])

export const addEntrantSchema = z
  .object({
    display_name: z.string().trim().min(1).max(60).optional(),
    username: z.string().trim().min(1).max(30).optional(),
    /** a member picked from the search */
    user_id: uuid.optional(),
    phone: phoneField.optional(),
    email: emailField.optional(),
    send_whatsapp: z.boolean().optional(),
    /** put them on the waitlist even if there is room (always, once the bracket exists) */
    to_waitlist: z.boolean().optional(),
  })
  .refine((v) => v.display_name || v.username || v.user_id, 'Enter a name or choose a member')
  .refine((v) => v.username || v.user_id || v.phone, { message: 'Enter the player\'s phone number', path: ['phone'] })

/** 10-digit Indian mobile number (what is stored and shown), or an error staff can act on. */
function cleanPhone(raw: string | null | undefined): string | null {
  if (raw == null || raw.trim() === '') return null
  const full = normalizePhone(raw)
  if (!full) throw badRequest('Enter a valid 10-digit mobile number')
  return full.slice(2)
}
const cleanEmail = (raw: string | null | undefined) => (raw ? raw.trim().toLowerCase() : null)

/** Names the player already holding this phone or email, so staff see why a registration was refused. */
async function assertContactFree(db: SupabaseClient, tournamentId: string, contact: { phone?: string | null; email?: string | null }, exceptId?: string) {
  for (const [column, value, label] of [['phone', contact.phone, 'phone number'], ['email', contact.email, 'email']] as const) {
    if (!value) continue
    let q = db.from('tournament_entrants').select('id, display_name').eq('tournament_id', tournamentId).neq('status', 'withdrawn')
    q = column === 'email' ? q.ilike('email', escapeLike(value)) : q.eq('phone', value)
    if (exceptId) q = q.neq('id', exceptId)
    const { data } = await q.limit(1).maybeSingle()
    if (data) throw badRequest(`This ${label} is already registered in this tournament as ${data.display_name}`)
  }
}

export const updateEntrantSchema = z
  .object({
    status: z.enum(['registered', 'waitlist', 'checked_in', 'withdrawn', 'disqualified']).optional(),
    payment_status: z.enum(['NOT_REQUIRED', 'PENDING', 'PAID']).optional(),
    display_name: z.string().trim().min(1).max(60).optional(),
    phone: phoneField.nullable().optional(),
    email: emailField.nullable().optional(),
    seed: z.number().int().min(1).max(1024).nullable().optional(),
    no_show: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Nothing to update')

/** Players who got a place because someone left are promoted from the waitlist, oldest first. */
export async function promoteWaitlist(db: SupabaseClient, tournamentId: string): Promise<number> {
  const t = await loadTournament(db, tournamentId)
  if (hasStarted(t)) return 0
  const free = t.max_players - t.registered_count
  if (free <= 0 || t.waitlist_count === 0) return 0
  const { data, error } = await db
    .from('tournament_entrants')
    .select('id')
    .eq('tournament_id', tournamentId)
    .eq('status', 'waitlist')
    .order('registered_at')
    .limit(free)
  if (error || !data?.length) return 0
  const { error: updateError } = await db.from('tournament_entrants').update({ status: 'registered' }).in('id', data.map((r) => r.id))
  if (updateError) throw fail('Failed to promote from the waitlist', updateError)
  await notifyEntrants(db, tournamentId, data.map((r) => r.id as string), 'moved_up')
  return data.length
}

export async function addEntrant(tournamentId: string, input: z.infer<typeof addEntrantSchema>, db: SupabaseClient = getSupabase()) {
  const t = await loadTournament(db, tournamentId)
  // once the bracket exists the only way in is the waitlist (a no-show can then be replaced by someone chosen from it)
  if (hasStarted(t) && !input.to_waitlist) throw badRequest('The bracket has been generated, so new players can only be added to the waitlist')

  let userId: string | null = null
  let name = input.display_name
  if (input.username || input.user_id) {
    const q = db.from('user_profiles').select('user_id, username, full_name')
    const { data: profile } = await (input.user_id ? q.eq('user_id', input.user_id) : q.ilike('username', escapeLike(input.username!))).maybeSingle()
    if (!profile) throw notFound(input.user_id ? 'Member not found' : 'No player has that username')
    userId = profile.user_id
    name = name ?? profile.full_name ?? profile.username
  }

  const phone = cleanPhone(input.phone)
  const email = cleanEmail(input.email)
  await assertContactFree(db, tournamentId, { phone, email })

  const { data, error } = await db
    .from('tournament_entrants')
    .insert({
      tournament_id: tournamentId,
      user_id: userId,
      display_name: name,
      phone,
      email,
      whatsapp_opt_in: input.send_whatsapp !== false,
      status: input.to_waitlist || t.registered_count >= t.max_players ? 'waitlist' : 'registered',
      payment_status: Number(t.entry_fee) > 0 ? 'PENDING' : 'NOT_REQUIRED',
    })
    .select()
    .single()
  if (error?.code === '23505') throw badRequest(/phone|email/.test(error.message ?? '') ? 'That phone number or email is already registered in this tournament' : 'That player is already registered')
  if (error) throw entrantWriteError('Failed to add the entrant', error)
  // members have a number on their account; staff-registered players have the one staff typed
  if (data?.id && (userId || (phone && input.send_whatsapp !== false))) await notifyEntrants(db, tournamentId, [data.id as string], 'registered')
  return data
}

export const importSchema = z.object({
  players: z.array(z.object({ name: z.string().trim().min(1).max(60), phone: phoneField, email: emailField.optional(), paid: z.boolean().optional() })).min(1).max(40),
  to_waitlist: z.boolean().optional(),
})

/** Registers a batch of players from a spreadsheet. Everyone listed goes in; a phone number that is missing or already used is left off and reported. No WhatsApp is sent. */
export async function importEntrants(tournamentId: string, input: z.infer<typeof importSchema>, db: SupabaseClient = getSupabase()) {
  const added: { name: string; status: string; note?: string }[] = []
  const failed: { name: string; reason: string }[] = []
  for (const p of input.players) {
    const base = { display_name: p.name, send_whatsapp: false, ...(input.to_waitlist ? { to_waitlist: true } : {}) }
    try {
      let row: Row | null
      let noPhone = false
      try {
        row = await addEntrant(tournamentId, { ...base, ...(p.phone ? { phone: p.phone } : {}), ...(p.email ? { email: p.email } : {}) }, db)
        if (!p.phone) noPhone = true
      } catch (e) {
        // a missing, invalid or already used number must not keep a listed player out: add them without it
        row = await addEntrant(tournamentId, base, db)
        noPhone = true
        void e
      }
      if (p.paid && row?.id) await db.from('tournament_entrants').update({ payment_status: 'PAID' }).eq('id', row.id)
      added.push({ name: p.name, status: String(row?.status ?? 'registered'), ...(noPhone ? { note: p.phone ? 'phone already used by another player, added without it' : 'no valid phone number' } : {}) })
    } catch (e) {
      failed.push({ name: p.name, reason: e instanceof Error ? e.message : 'Failed' })
    }
  }
  return { added, failed }
}

export const entrantsPdfQuery = z.object({ list: z.enum(['registered', 'waitlist', 'active', 'all']).default('active'), order: z.enum(['registered', 'name']).default('registered') })

/** A printable list of the players (name, phone, first match time, status and a sign column) for staff; contacts are staff-only. */
export async function entrantsPdf(tournamentId: string, list: z.infer<typeof entrantsPdfQuery>['list'], order: z.infer<typeof entrantsPdfQuery>['order'] = 'registered', db: SupabaseClient = getSupabase()) {
  const d = await getTournamentDetail(tournamentId, db, { contacts: true })
  return buildEntrantsPdf(d.tournament as { name: string }, d.entrants, list, new Date(), order, d.matches)
}

export const bracketPdfSchema = z.object({ order: z.array(uuid).max(512).optional() }).default({})

/**
 * The bracket as a PDF with players' phone numbers and the waitlist. Once the bracket exists this is the real one; before that
 * it is a preview, drawn in the `order` the staff screen is showing (so the sheet matches what they see).
 */
export async function bracketPdf(tournamentId: string, order: string[] | undefined, db: SupabaseClient = getSupabase()) {
  const d = await getTournamentDetail(tournamentId, db, { contacts: true })
  const started = d.matches.length > 0
  let settings: ScheduleSettings | undefined
  if (!started) {
    const { data } = await db.from('tournaments').select('schedule_settings').eq('id', tournamentId).maybeSingle()
    settings = (data?.schedule_settings as ScheduleSettings | null) ?? undefined // so the preview sheet shows the match times that were set
  }
  const matches = started ? d.matches : (await previewBracket(tournamentId, order, db, settings)).matches
  return buildBracketPdf(d.tournament as { name: string }, matches as never[], d.entrants, { preview: !started })
}

async function loadEntrant(db: SupabaseClient, tournamentId: string, entrantId: string): Promise<Row> {
  const { data, error } = await db.from('tournament_entrants').select('*').eq('id', entrantId).eq('tournament_id', tournamentId).maybeSingle()
  if (error) throw fail('Failed to load the entrant', error)
  if (!data) throw notFound('Entrant not found')
  return data
}

export async function updateEntrant(
  tournamentId: string, entrantId: string, input: z.infer<typeof updateEntrantSchema>, db: SupabaseClient = getSupabase(),
) {
  const [t, entrant] = await Promise.all([loadTournament(db, tournamentId), loadEntrant(db, tournamentId, entrantId)])
  const changes = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined))
  const started = hasStarted(t)

  if (started) {
    if ('seed' in changes) throw badRequest('Seeds cannot change after the bracket has been generated')
    if (changes.status && changes.status !== entrant.status && !TERMINAL.includes(changes.status as string)) {
      throw badRequest('After the bracket is generated an entrant can only withdraw or be disqualified')
    }
  }
  if (changes.status && PLAYING.includes(changes.status as string) && !PLAYING.includes(entrant.status) && t.registered_count >= t.max_players) {
    throw badRequest('The tournament is full')
  }

  if ('phone' in changes) changes.phone = cleanPhone(changes.phone as string | null)
  if ('email' in changes) changes.email = cleanEmail(changes.email as string | null)
  if (changes.phone || changes.email) await assertContactFree(db, tournamentId, { phone: changes.phone as string | null, email: changes.email as string | null }, entrantId)

  const { data, error } = await db.from('tournament_entrants').update(changes).eq('id', entrantId).select().maybeSingle()
  if (error?.code === '23505') throw badRequest('That phone number or email is already registered in this tournament')
  if (error) throw entrantWriteError('Failed to update the entrant', error)
  if (!data) throw notFound('Entrant not found')

  // staff promoted a waiting player by hand
  if (entrant.status === 'waitlist' && changes.status && PLAYING.includes(changes.status as string)) {
    await notifyEntrants(db, tournamentId, [entrantId], 'moved_up')
  }

  if (changes.status && TERMINAL.includes(changes.status as string) && !TERMINAL.includes(entrant.status)) {
    if (started) await settleForfeits(db, tournamentId)
    else await promoteWaitlist(db, tournamentId)
  }
  return data
}

export async function removeEntrant(tournamentId: string, entrantId: string, db: SupabaseClient = getSupabase()) {
  const t = await loadTournament(db, tournamentId)
  if (hasStarted(t)) throw badRequest('After the bracket is generated, withdraw or disqualify the entrant instead')
  await loadEntrant(db, tournamentId, entrantId)
  const { error } = await db.from('tournament_entrants').delete().eq('id', entrantId)
  if (error) throw fail('Failed to remove the entrant', error)
  await promoteWaitlist(db, tournamentId)
  return { message: 'Entrant removed' }
}

// ---- bracket ------------------------------------------------------------------------------------

export const bracketSchema = z.object({ order: z.array(uuid).max(1024).optional(), schedule: scheduleSettingsSchema.optional() }).default({})

const byRegistration = (a: Row, b: Row) =>
  (a.seed ?? Infinity) - (b.seed ?? Infinity) || String(a.registered_at).localeCompare(String(b.registered_at))

/** Works out the seeding and matches for a tournament without saving anything. */
async function planBracket(db: SupabaseClient, tournamentId: string, order?: string[]) {
  const t = await loadTournament(db, tournamentId)
  if (t.status === 'completed') throw badRequest('This tournament is finished')
  const { data, error } = await db.from('tournament_entrants').select('*').eq('tournament_id', tournamentId).in('status', PLAYING)
  if (error) throw fail('Failed to load the entrants', error)
  const entrants = (data ?? []) as Row[]
  if (entrants.length < 2) throw badRequest('At least 2 registered entrants are needed to make a bracket')

  const ids = entrants.map((e) => e.id as string)
  let ordered: string[]
  if (order) {
    if (order.length !== ids.length || new Set(order).size !== order.length || order.some((id) => !ids.includes(id))) {
      throw badRequest('The order must list every registered entrant exactly once')
    }
    ordered = order
  } else if (t.seeding === 'manual') {
    ordered = entrants.slice().sort(byRegistration).map((e) => e.id)
  } else {
    ordered = shuffle(ids)
  }

  const matches =
    t.tournament_type === 'knockout'
      ? generateSingleElimination(ordered, { bestOf: t.best_of, thirdPlace: t.third_place_match })
      : generateRoundRobin(ordered, { bestOf: t.best_of, doubleRound: t.double_round_robin })
  return { t, entrants, ordered, matches }
}

function describeMatches(t: Row, matches: GeneratedMatch[], names: Map<string, string>) {
  const rounds = totalRounds(matches)
  return matches.map((m) => ({
    ...m,
    entrant1_name: m.entrant1_id ? names.get(m.entrant1_id) ?? null : null,
    entrant2_name: m.entrant2_id ? names.get(m.entrant2_id) ?? null : null,
    winner_name: m.winner_id ? names.get(m.winner_id) ?? null : null,
    round_name: t.tournament_type === 'knockout' ? roundName(m.round, rounds, m.bracket) : `Round ${m.round}`,
  }))
}

/** Remembers the match-time settings the staff typed, so generating the bracket afterwards uses the same ones. Never fails the caller. */
async function rememberSchedule(db: SupabaseClient, tournamentId: string, settings: ScheduleSettings) {
  const { error } = await db.from('tournaments').update({ schedule_settings: settings }).eq('id', tournamentId)
  if (error) console.error('Could not save the schedule settings:', error.message)
}

/**
 * The seeding and matches that generating would create, and, when match-time settings are given, the approximate kick-off
 * time and console of every match (the same plan the real bracket gets, since it only depends on the shape of the bracket).
 */
export async function previewBracket(tournamentId: string, order: string[] | undefined, db: SupabaseClient = getSupabase(), schedule?: ScheduleSettings) {
  const { t, entrants, ordered, matches } = await planBracket(db, tournamentId, order)
  const names = new Map(entrants.map((e) => [e.id as string, e.display_name as string]))
  let described: Row[] = describeMatches(t, matches, names)
  let timing: { scheduled: number; unscheduled: number; first: string | null; last: string | null } | null = null
  if (schedule) {
    const plan = planSchedule(matches.filter((m) => m.status !== 'bye'), schedule)
    const at = new Map(plan.items.map((i) => [i.id, i]))
    described = described.map((m) => {
      const slot = at.get(m.id as string)
      return slot ? { ...m, scheduled_at: fromIstString(`${slot.at}:00`).toISOString(), console_no: slot.console } : m
    })
    const times = plan.items.map((i) => i.at).sort()
    timing = { scheduled: plan.items.length, unscheduled: plan.unscheduled.length, first: times[0] ?? null, last: times[times.length - 1] ?? null }
    await rememberSchedule(db, tournamentId, schedule)
  }
  return {
    order: ordered.map((id, i) => ({ id, seed: i + 1, display_name: names.get(id) })),
    rounds: totalRounds(matches),
    matches: described,
    schedule: timing,
  }
}

/**
 * After no-shows are marked: draws the bracket again so players who are here meet each other and no-shows meet
 * no-shows (see noShowOrder). Only allowed while no real result is entered; the database refuses otherwise.
 */
export const reshuffleSchema = z.object({ replace_from_waitlist: z.boolean().default(true) }).default({ replace_from_waitlist: true })

export async function reshuffleBracket(
  tournamentId: string,
  db: SupabaseClient = getSupabase(),
  rng: () => number = Math.random,
  opts: { replaceFromWaitlist?: boolean } = {},
) {
  const t = await loadTournament(db, tournamentId)
  if (!hasStarted(t)) throw badRequest('Generate the bracket first')
  if (t.tournament_type !== 'knockout') throw badRequest('Only a knockout bracket can be reshuffled')
  const { data, error } = await db
    .from('tournament_entrants')
    .select('id, no_show, status, registered_at')
    .eq('tournament_id', tournamentId)
    .in('status', [...PLAYING, 'waitlist'])
  if (error) throw fail('Failed to load the entrants', error)
  const all = ((data ?? []) as Row[]).sort((x, y) => String(x.registered_at).localeCompare(String(y.registered_at)))
  let playing = all.filter((e) => PLAYING.includes(e.status))
  const waiting = all.filter((e) => e.status === 'waitlist')
  if (playing.length < 2) throw badRequest('At least 2 registered entrants are needed to make a bracket')

  // Players waiting for a place take the place of no-shows, one for one, oldest first.
  let swapOut: Row[] = []
  let swapIn: Row[] = []
  if (opts.replaceFromWaitlist) {
    const k = Math.min(playing.filter((e) => e.no_show === true).length, waiting.length)
    swapOut = playing.filter((e) => e.no_show === true).slice(0, k)
    swapIn = waiting.slice(0, k)
  }

  if (swapOut.length) {
    // refuse before touching anyone if a real result already exists
    const { data: played, error: playedError } = await db.from('tournament_matches').select('id').eq('tournament_id', tournamentId).in('status', ['live', 'completed']).limit(1)
    if (playedError) throw fail('Failed to check the matches', playedError)
    if (played?.length) throw mapRpcError({ message: 'ALREADY_STARTED' }, 'Failed to reshuffle', TOURNAMENT_ERRORS)

    const out = swapOut.map((e) => e.id as string)
    const inn = swapIn.map((e) => e.id as string)
    const first = await db.from('tournament_entrants').update({ status: 'withdrawn' }).in('id', out)
    if (first.error) throw fail('Failed to replace the no-shows', first.error)
    const second = await db.from('tournament_entrants').update({ status: 'registered' }).in('id', inn)
    if (second.error) {
      await db.from('tournament_entrants').update({ status: 'registered' }).in('id', out)
      throw fail('Failed to bring in the waitlist', second.error)
    }
    playing = [...playing.filter((e) => !out.includes(e.id)), ...swapIn.map((e) => ({ ...e, status: 'registered', no_show: false }))]
  }

  const order = noShowOrder(playing.map((e) => ({ id: e.id as string, absent: e.no_show === true })), rng)
  try {
    await startBracket(tournamentId, order, db)
  } catch (e) {
    // put everyone back as they were so a failed reshuffle changes nothing
    if (swapOut.length) {
      await db.from('tournament_entrants').update({ status: 'registered' }).in('id', swapOut.map((x) => x.id as string))
      await db.from('tournament_entrants').update({ status: 'waitlist' }).in('id', swapIn.map((x) => x.id as string))
    }
    throw e
  }
  // told only now, when their place is certain (a failed reshuffle above puts them back on the waitlist)
  if (swapIn.length) await notifyEntrants(db, tournamentId, swapIn.map((x) => x.id as string), 'moved_up')
  return {
    reshuffled: true,
    replaced: swapOut.length,
    no_shows: playing.filter((e) => e.no_show === true).length,
    present: playing.filter((e) => e.no_show !== true).length,
  }
}

export async function startBracket(tournamentId: string, order: string[] | undefined, db: SupabaseClient = getSupabase(), schedule?: ScheduleSettings) {
  const { ordered, matches } = await planBracket(db, tournamentId, order)
  const { error } = await db.rpc('save_bracket', {
    p_tournament_id: tournamentId,
    p_matches: matches,
    p_seeds: ordered.map((id, i) => ({ id, seed: i + 1 })),
  })
  if (error) throw mapRpcError(error, 'Failed to generate the bracket', TOURNAMENT_ERRORS)

  // give every match its time and console from the settings the staff set (given now, or saved earlier); a failure here never undoes the bracket
  try {
    let settings = schedule ?? null
    if (!settings) {
      const { data } = await db.from('tournaments').select('schedule_settings').eq('id', tournamentId).maybeSingle()
      settings = (data?.schedule_settings as ScheduleSettings | null) ?? null
    }
    if (settings) await generateSchedule(tournamentId, { settings, replan_from_now: false }, db)
  } catch (e) {
    console.error('The bracket was made, but its match times could not be planned:', e instanceof Error ? e.message : e)
  }
  return getTournamentDetail(tournamentId, db)
}

export const swapSchema = z
  .object({ out_entrant_id: uuid, in_entrant_id: uuid.optional(), in_user_id: uuid.optional() })
  .refine((v) => !!v.in_entrant_id !== !!v.in_user_id, 'Choose one player to bring in')

/**
 * Staff choose which waitlisted player takes the place of which no-show. Only that one slot changes; every other pairing
 * stays as drawn. The player coming in is told on WhatsApp.
 */
export async function swapWaitlistIntoBracket(tournamentId: string, input: z.infer<typeof swapSchema>, db: SupabaseClient = getSupabase()) {
  const t = await loadTournament(db, tournamentId)

  // A member who is not in this tournament yet is entered first (as waiting) so the swap can take them in. Undone if the swap fails.
  let inId = input.in_entrant_id as string | undefined
  let created = false
  let reinstated = false
  if (inId) {
    // someone who withdrew earlier can be brought back into a place: they wait for a moment so the swap can take them in
    const { data: existing } = await db.from('tournament_entrants').select('status').eq('id', inId).eq('tournament_id', tournamentId).maybeSingle()
    if (existing?.status === 'withdrawn') {
      const { error: backError } = await db.from('tournament_entrants').update({ status: 'waitlist' }).eq('id', inId)
      if (backError?.code === '23505') throw badRequest('That player is already entered again under another entry. Use that entry instead')
      if (backError) throw entrantWriteError('Failed to bring the player back', backError)
      reinstated = true
    }
  } else {
    const { data: profile } = await db.from('user_profiles').select('user_id, username, full_name').eq('user_id', input.in_user_id!).maybeSingle()
    if (!profile) throw notFound('Member not found')
    const { data: row, error: insertError } = await db
      .from('tournament_entrants')
      .insert({ tournament_id: tournamentId, user_id: profile.user_id, display_name: profile.full_name || profile.username, status: 'waitlist', payment_status: Number(t.entry_fee) > 0 ? 'PENDING' : 'NOT_REQUIRED' })
      .select('id')
      .single()
    if (insertError?.code === '23505') throw badRequest('That member is already entered in this tournament. Pick them from the list of entrants instead')
    if (insertError) throw entrantWriteError('Failed to enter the member', insertError)
    inId = row.id as string
    created = true
  }

  const { error } = await db.rpc('swap_bracket_entrant', { p_tournament_id: tournamentId, p_out: input.out_entrant_id, p_in: inId })
  if (error && created) await db.from('tournament_entrants').delete().eq('id', inId!)
  if (error && reinstated) await db.from('tournament_entrants').update({ status: 'withdrawn' }).eq('id', inId!)
  if (error) {
    const missing = error.code === 'PGRST202' || /could not find the function/i.test(error.message ?? '')
    if (missing) throw new ApiError(503, 'The database is missing swap_bracket_entrant. Run sql/setup/18_bracket_swap.sql in Supabase, then try again.')
    throw mapRpcError(error, 'Failed to put the player into the bracket', { ...TOURNAMENT_ERRORS, ALREADY_STARTED: [400, 'That player\'s match is already finished or has a score, so they can no longer be replaced'] })
  }
  await notifyEntrants(db, tournamentId, [inId!], 'moved_up')
  return getTournamentDetail(tournamentId, db, { contacts: true })
}

// ---- results ------------------------------------------------------------------------------------

export const resultSchema = z.object({
  score1: z.number().int().min(0).max(999).nullish(),
  score2: z.number().int().min(0).max(999).nullish(),
  winner_id: uuid.nullish(),
  walkover: z.boolean().default(false),
})

export const matchUpdateSchema = z
  .object({
    status: z.enum(['ready', 'live']).optional(),
    scheduled_at: instant.nullable().optional(),
    station_id: uuid.nullable().optional(),
    notes: z.string().trim().max(300).nullable().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Nothing to update')

interface ForfeitMatch { id: string; round: number; position: number; entrant1_id: string | null; entrant2_id: string | null }

/**
 * When an entrant has withdrawn or been disqualified, every match they are due to play is awarded to the other side.
 * If both are out the better seed gets it so the bracket can still move on. Returns null when nothing is left to settle.
 */
export function findForfeit(matches: ForfeitMatch[], out: Map<string, number | null>): { matchId: string; winnerId: string } | null {
  const sorted = matches.slice().sort((a, b) => a.round - b.round || a.position - b.position)
  for (const m of sorted) {
    const a = m.entrant1_id
    const b = m.entrant2_id
    if (!a || !b) continue
    const aOut = out.has(a)
    const bOut = out.has(b)
    if (aOut && !bOut) return { matchId: m.id, winnerId: b }
    if (bOut && !aOut) return { matchId: m.id, winnerId: a }
    if (aOut && bOut) return { matchId: m.id, winnerId: (out.get(a) ?? Infinity) <= (out.get(b) ?? Infinity) ? a : b }
  }
  return null
}

export async function settleForfeits(db: SupabaseClient, tournamentId: string): Promise<{ settled: number; completed: boolean }> {
  const t = await loadTournament(db, tournamentId)
  if (t.status !== 'active') return { settled: 0, completed: false }
  const { data: gone } = await db
    .from('tournament_entrants').select('id, seed').eq('tournament_id', tournamentId).in('status', TERMINAL)
  if (!gone?.length) return { settled: 0, completed: false }
  const out = new Map<string, number | null>(gone.map((e) => [e.id as string, e.seed as number | null]))

  let settled = 0
  let completed = false
  for (let i = 0; i < 1000; i++) {
    const { data: open } = await db
      .from('tournament_matches')
      .select('id, round, position, entrant1_id, entrant2_id')
      .eq('tournament_id', tournamentId)
      .in('status', ['ready', 'live'])
    const next = findForfeit((open ?? []) as ForfeitMatch[], out)
    if (!next) break
    const { data, error } = await db.rpc('report_match_result', {
      p_match_id: next.matchId, p_score1: null, p_score2: null, p_winner: next.winnerId, p_walkover: true,
    })
    if (error) throw mapRpcError(error, 'Failed to settle a forfeit', TOURNAMENT_ERRORS)
    settled++
    if (data?.tournament_completed) { completed = true; break }
  }
  if (completed) await finalizeLeague(db, tournamentId)
  return { settled, completed }
}

/** A finished league has no final to read the champion from; take it from the table. */
export async function finalizeLeague(db: SupabaseClient, tournamentId: string): Promise<string | null> {
  const t = await loadTournament(db, tournamentId)
  if (t.tournament_type !== 'league' || t.status !== 'completed' || t.champion_entrant_id) return t.champion_entrant_id ?? null
  const [entrants, matches] = await Promise.all([
    db.from('tournament_entrants').select('id, seed, registered_at').eq('tournament_id', tournamentId),
    db.from('tournament_matches').select('entrant1_id, entrant2_id, score1, score2, winner_id, status').eq('tournament_id', tournamentId),
  ])
  const ids = ((entrants.data ?? []) as Row[]).sort(byRegistration).map((e) => e.id as string)
  const table = computeStandings(ids, (matches.data ?? []) as never[])
  const champion = table[0]?.entrant_id ?? null
  if (champion) await db.from('tournaments').update({ champion_entrant_id: champion }).eq('id', tournamentId)
  return champion
}

async function tournamentOfMatch(db: SupabaseClient, matchId: string): Promise<Row> {
  const { data, error } = await db.from('tournament_matches').select('id, tournament_id, status').eq('id', matchId).maybeSingle()
  if (error) throw fail('Failed to load the match', error)
  if (!data) throw notFound('Match not found')
  return data
}

export async function reportResult(matchId: string, input: z.infer<typeof resultSchema>, db: SupabaseClient = getSupabase()) {
  const match = await tournamentOfMatch(db, matchId)
  const { data, error } = await db.rpc('report_match_result', {
    p_match_id: matchId,
    p_score1: input.score1 ?? null,
    p_score2: input.score2 ?? null,
    p_winner: input.winner_id ?? null,
    p_walkover: input.walkover,
  })
  if (error) throw mapRpcError(error, 'Failed to save the result', TOURNAMENT_ERRORS)

  let completed = Boolean(data?.tournament_completed)
  if (completed) await finalizeLeague(db, match.tournament_id)
  else {
    const forfeits = await settleForfeits(db, match.tournament_id)
    completed = forfeits.completed
  }
  return { ...data, tournament_completed: completed }
}

export async function undoResult(matchId: string, db: SupabaseClient = getSupabase()) {
  await tournamentOfMatch(db, matchId)
  const { data, error } = await db.rpc('undo_match_result', { p_match_id: matchId })
  if (error) throw mapRpcError(error, 'Failed to undo the result', TOURNAMENT_ERRORS)
  return data
}

export async function updateMatch(matchId: string, input: z.infer<typeof matchUpdateSchema>, db: SupabaseClient = getSupabase()) {
  const match = await tournamentOfMatch(db, matchId)
  const changes = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined))
  if (changes.status === 'live' && match.status !== 'ready') throw badRequest('Only a match with both sides known can go live')
  if (changes.status === 'ready' && match.status !== 'live') throw badRequest('Only a live match can be set back to ready')
  const { data, error } = await db.from('tournament_matches').update(changes).eq('id', matchId).select().maybeSingle()
  if (error?.code === '23503') throw badRequest('That station does not exist')
  if (error) throw fail('Failed to update the match', error)
  return data
}

// ---- detail -------------------------------------------------------------------------------------

/** Everything the manage screen needs in one call: settings, live counts, entrants (with team members), matches and standings. */
export async function getTournamentDetail(tournamentId: string, db: SupabaseClient = getSupabase(), opts: { contacts?: boolean } = {}) {
  const t = await loadTournament(db, tournamentId)
  const [entrantsRes, matchesRes] = await Promise.all([
    db.from('tournament_entrants').select('*').eq('tournament_id', tournamentId),
    db.from('tournament_matches').select('*').eq('tournament_id', tournamentId).order('round').order('position'),
  ])
  if (entrantsRes.error || matchesRes.error) throw fail('Failed to load the tournament', entrantsRes.error ?? matchesRes.error)
  let entrants = ((entrantsRes.data ?? []) as Row[]).sort(byRegistration)
  const matches = (matchesRes.data ?? []) as Row[]

  // staff screens only: email and phone of each entrant (a team's contact is its captain)
  if (opts.contacts) {
    const { data: contacts, error: contactError } = await db.rpc('tournament_contacts', { p_tournament_id: tournamentId })
    if (contactError) console.error('Failed to load entrant contacts:', contactError) // the screens still work without them
    const byEntrant = new Map(((contacts ?? []) as Row[]).map((c) => [c.entrant_id as string, c]))
    entrants = entrants.map((e) => ({ ...e, email: byEntrant.get(e.id)?.email ?? e.email ?? null, phone: byEntrant.get(e.id)?.phone ?? e.phone ?? null }))
  }

  // team members, for team entrants
  const teamIds = entrants.map((e) => e.team_id).filter(Boolean) as string[]
  const membersByTeam = new Map<string, { user_id: string; name: string; status: string }[]>()
  if (teamIds.length) {
    const { data: members } = await db.from('tournament_team_members').select('team_id, user_id, status').in('team_id', teamIds)
    const userIds = Array.from(new Set((members ?? []).map((m) => m.user_id as string)))
    const { data: profiles } = userIds.length
      ? await db.from('user_profiles').select('user_id, username, full_name').in('user_id', userIds)
      : { data: [] as Row[] }
    const nameOf = new Map((profiles ?? []).map((p) => [p.user_id as string, (p.full_name || p.username) as string]))
    for (const m of members ?? []) {
      membersByTeam.set(m.team_id, [...(membersByTeam.get(m.team_id) ?? []), { user_id: m.user_id, name: nameOf.get(m.user_id) ?? 'Player', status: m.status }])
    }
  }

  const names = new Map(entrants.map((e) => [e.id as string, e.display_name as string]))
  const days = await daysInfo(db, t)
  const rounds = totalRounds(matches as never[])
  const described = matches.map((m) => ({
    ...m,
    entrant1_name: m.entrant1_id ? names.get(m.entrant1_id) ?? null : null,
    entrant2_name: m.entrant2_id ? names.get(m.entrant2_id) ?? null : null,
    winner_name: m.winner_id ? names.get(m.winner_id) ?? null : null,
    round_name: t.tournament_type === 'knockout' ? roundName(m.round, rounds, m.bracket) : `Round ${m.round}`,
  }))

  const standings =
    t.tournament_type === 'league' && matches.length
      ? computeStandings(entrants.filter((e) => matches.some((m) => m.entrant1_id === e.id || m.entrant2_id === e.id)).map((e) => e.id), matches as never[])
          .map((row) => ({ ...row, display_name: names.get(row.entrant_id) ?? null }))
      : []

  return {
    tournament: t,
    entrants: entrants.map((e) => ({ ...e, team_members: e.team_id ? membersByTeam.get(e.team_id) ?? [] : [] })),
    matches: described,
    rounds,
    standings,
    goals: t.tournament_type === 'knockout' ? goalsTable(entrants.map((e) => ({ id: e.id as string, display_name: e.display_name as string })), matches as never[]) : [],
    champion_name: t.champion_entrant_id ? names.get(t.champion_entrant_id) ?? null : null,
    final_ranking: t.tournament_type === 'knockout' ? finalRanking(entrants.map((e) => ({ id: e.id as string, display_name: e.display_name as string })), matches as never[]) : [],
    days,
  }
}

export interface DayInfo { id: string; name: string; day_no: number | null; status: string; max_players: number; registered_count: number; waitlist_count: number; starts_at: string | null; ends_at: string | null; champion_name: string | null }

/**
 * For a tournament split over days: its days (when it is the hub) or its sibling days and the hub (when it is one day).
 * Null for an ordinary tournament. Never fails the page: before the days SQL has been run it simply finds nothing.
 */
async function daysInfo(db: SupabaseClient, t: Row): Promise<{ parent: { id: string; name: string } | null; days: DayInfo[] } | null> {
  const hubId = (t.split_days ? t.id : t.parent_id) as string | null | undefined
  if (!hubId) return null
  const [{ data: rows }, { data: hub }] = await Promise.all([
    db.from('tournament_overview').select('*').eq('parent_id', hubId).order('day_no'),
    t.split_days ? Promise.resolve({ data: null }) : db.from('tournaments').select('id, name').eq('id', hubId).maybeSingle(),
  ])
  const list = (rows ?? []) as Row[]
  const champs = list.map((r) => r.champion_entrant_id).filter(Boolean) as string[]
  const { data: champRows } = champs.length ? await db.from('tournament_entrants').select('id, display_name').in('id', champs) : { data: [] as Row[] }
  const champName = new Map(((champRows ?? []) as Row[]).map((c) => [c.id as string, c.display_name as string]))
  return {
    parent: hub ? { id: hub.id as string, name: hub.name as string } : null,
    days: list.map((r) => ({
      id: r.id, name: r.name, day_no: r.day_no ?? null, status: r.status, max_players: r.max_players, registered_count: r.registered_count,
      waitlist_count: r.waitlist_count, starts_at: r.starts_at ?? null, ends_at: r.ends_at ?? null, champion_name: r.champion_entrant_id ? champName.get(r.champion_entrant_id) ?? null : null,
    })),
  }
}

// ---- poster and banner images -------------------------------------------------------------------

export const IMAGE_BUCKET = 'tournament-images'
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024 // Vercel functions accept about 4.5 MB request bodies
export const imageKind = z.enum(['banner', 'poster'])
export type ImageKind = z.infer<typeof imageKind>

/** Decides the type from the file's first bytes, never from the name or the browser's claim. */
export function sniffImage(bytes: Uint8Array): { type: string; ext: string } | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { type: 'image/jpeg', ext: 'jpg' }
  if (bytes.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => bytes[i] === b)) return { type: 'image/png', ext: 'png' }
  if (bytes.length >= 12 && String.fromCharCode(...Array.from(bytes.slice(0, 4))) === 'RIFF' && String.fromCharCode(...Array.from(bytes.slice(8, 12))) === 'WEBP') return { type: 'image/webp', ext: 'webp' }
  return null
}

function storagePath(url: string | null | undefined): string | null {
  const marker = `/${IMAGE_BUCKET}/`
  const i = url ? url.indexOf(marker) : -1
  return url && i >= 0 ? decodeURIComponent(url.slice(i + marker.length).split('?')[0]) : null
}

export async function setTournamentImage(tournamentId: string, kind: ImageKind, bytes: Uint8Array, db: SupabaseClient = getSupabase()) {
  if (bytes.length === 0) throw badRequest('Choose an image')
  if (bytes.length > MAX_IMAGE_BYTES) throw badRequest('The image is too large (4 MB at most)')
  const found = sniffImage(bytes)
  if (!found) throw badRequest('Use a JPEG, PNG or WebP image')
  const t = await loadTournament(db, tournamentId)

  // a new file name every time, so browsers and link previews never keep showing the old picture
  const path = `${tournamentId}/${kind}-${Date.now()}.${found.ext}`
  const { error } = await db.storage.from(IMAGE_BUCKET).upload(path, bytes, { contentType: found.type, upsert: false })
  if (error) throw fail('Failed to upload the image', error)
  const url = db.storage.from(IMAGE_BUCKET).getPublicUrl(path).data.publicUrl

  const column = `${kind}_image`
  const { error: updateError } = await db.from('tournaments').update({ [column]: url }).eq('id', tournamentId)
  if (updateError) {
    await db.storage.from(IMAGE_BUCKET).remove([path])
    throw fail('Failed to save the image', updateError)
  }
  const old = storagePath(t[column])
  if (old) await db.storage.from(IMAGE_BUCKET).remove([old])
  return { url }
}

export async function removeTournamentImage(tournamentId: string, kind: ImageKind, db: SupabaseClient = getSupabase()) {
  const t = await loadTournament(db, tournamentId)
  const column = `${kind}_image`
  const { error } = await db.from('tournaments').update({ [column]: null }).eq('id', tournamentId)
  if (error) throw fail('Failed to remove the image', error)
  const old = storagePath(t[column])
  if (old) await db.storage.from(IMAGE_BUCKET).remove([old])
  return { message: 'Image removed' }
}
