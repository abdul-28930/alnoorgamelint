import { describe, expect, it } from 'vitest'
import { formatPlanDuration, neoCardWhatsappUrl } from './whatsappLink'

describe('neoCardWhatsappUrl', () => {
  it('targets the Neo Card number with the plan in the message', () => {
    const url = new URL(neoCardWhatsappUrl({ name: '10 hours', price: 700, minutes: 600 }))
    expect(url.origin + url.pathname).toBe('https://wa.me/917338940022')
    expect(url.searchParams.get('text')).toBe('Hi, I\'d like to buy the Neo Card "10 hours" (10 hrs for ₹700).')
  })
})

describe('formatPlanDuration', () => {
  it('formats hours and minutes', () => {
    expect(formatPlanDuration(300)).toBe('5 hrs')
    expect(formatPlanDuration(60)).toBe('1 hr')
    expect(formatPlanDuration(189)).toBe('3h 9m')
    expect(formatPlanDuration(45)).toBe('45 min')
  })
})
