/** Number customers message to buy a Neo Card (country code + number, digits only). */
export const NEO_CARD_WHATSAPP_NUMBER = '917338940022'

export interface NeoPlanLike {
  name: string
  price: number | string
  minutes: number
}

export function formatPlanDuration(minutes: number): string {
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  if (h && m) return `${h}h ${m}m`
  if (h) return `${h} hr${h === 1 ? '' : 's'}`
  return `${m} min`
}

/** wa.me link that opens WhatsApp with a ready-to-send message for the chosen plan. */
export function neoCardWhatsappUrl(plan: NeoPlanLike, number = NEO_CARD_WHATSAPP_NUMBER): string {
  const text = `Hi, I'd like to buy the Neo Card "${plan.name}" (${formatPlanDuration(plan.minutes)} for ₹${plan.price}).`
  return `https://wa.me/${number}?text=${encodeURIComponent(text)}`
}
