import { describe, expect, it } from 'vitest'
import { parseSpreadsheet } from '../../lib/importPlayers'

const csv = [
  'Timestamp,Name,WhatsApp Number,GPay Transaction ID / UTR Number,Upload Payment Screenshot,Phone Number',
  '11/29/2026 13:08:15,"DILIPDHARSHAN ( Ampl",9360370046,669998866380,https://drive.google.com/open?id=1,9360370046',
  ',naveen,8667220302,CASH,,8667220302',
  ',Kishore,99629 89041,UPI,,99629 89041',
  ',Fayaz,7092483333,fayaz.3@superyes,x,7092483333',
  ',Dup,8667220302,CASH,,',
  ',NoPhone,123,CASH,,',
  ',,9876543210,CASH,,',
].join('\n')

describe('parseSpreadsheet', () => {
  const r = parseSpreadsheet(csv)
  it('finds the columns', () => expect(r.columns).toMatchObject({ name: 'Name', phone: 'WhatsApp Number', payment: 'GPay Transaction ID / UTR Number' }))
  it('keeps every named player, cleaning phone numbers', () => expect(r.rows.map((x) => [x.name, x.phone])).toEqual([['DILIPDHARSHAN ( Ampl', '9360370046'], ['naveen', '8667220302'], ['Kishore', '9962989041'], ['Fayaz', '7092483333'], ['Dup', '8667220302'], ['NoPhone', ''], ]))
  it('skips only rows without a name', () => expect(r.skipped.map((x) => x.line)).toEqual([8]))
  it('treats a filled payment cell as paid', () => expect(r.rows.every((x) => x.paid)).toBe(true))
  it('accepts tab-separated paste', () => expect(parseSpreadsheet('Name\tPhone\nAsh\t9000000001').rows).toHaveLength(1))
})
