import { requireRole } from '@/server/auth'
import { parseJson, route } from '@/server/http'
import { uuidParam } from '@/server/services/bookings'
import { importEntrants, importSchema } from '@/server/services/admin/tournaments'

export const dynamic = 'force-dynamic'

// Register a batch of players from an uploaded spreadsheet (the page sends a few dozen at a time).
export const POST = route(async (req, ctx: { params: { id: string } }) => {
  await requireRole(req, ['staff', 'admin'])
  return importEntrants(uuidParam.parse(ctx.params.id), await parseJson(req, importSchema))
})
