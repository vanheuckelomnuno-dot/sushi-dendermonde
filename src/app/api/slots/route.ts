import { NextRequest, NextResponse } from 'next/server'
import type { RowDataPacket } from 'mysql2'
import { getPool } from '@/lib/db'

// ── PIN-beveiliging ───────────────────────────────────────────────────────────
declare global {
  // eslint-disable-next-line no-var
  var _pinFailMapSlots: Map<string, { count: number; blockedUntil: number }> | undefined
}
function getPinFailMap() {
  if (!global._pinFailMapSlots) global._pinFailMapSlots = new Map()
  return global._pinFailMapSlots
}
function checkPin(req: NextRequest): NextResponse | null {
  const pin = process.env.BEHEER_PIN
  if (!pin) return NextResponse.json({ error: 'Beheerpaneel niet beschikbaar' }, { status: 503 })
  const ip    = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown'
  const map   = getPinFailMap()
  const now   = Date.now()
  const entry = map.get(ip)
  if (entry && now < entry.blockedUntil) {
    const resterend = Math.ceil((entry.blockedUntil - now) / 60_000)
    return NextResponse.json({ error: `Te veel pogingen. Probeer over ${resterend} min opnieuw.` }, { status: 429 })
  }
  const correct = req.headers.get('x-pin') === pin
  if (!correct) {
    const huidig = (!entry || now >= entry.blockedUntil) ? 1 : entry.count + 1
    map.set(ip, { count: huidig, blockedUntil: huidig >= 10 ? now + 15 * 60_000 : 0 })
    return NextResponse.json({ error: 'Verboden' }, { status: 403 })
  }
  map.delete(ip)
  return null
}

// ── Helpers ───────────────────────────────────────────────────────────────────

// Alle mogelijke 15-min slots 16:00–21:00
function alleSlots(): string[] {
  const slots: string[] = []
  for (let h = 16; h <= 21; h++) {
    for (let m = 0; m < 60; m += 15) {
      if (h === 21 && m > 0) break
      slots.push(`${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}`)
    }
  }
  return slots
}

// Datum valideren: YYYY-MM-DD
function isGeldigeDatum(d: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(new Date(d).getTime())
}

// Dag van de week: 0=zo,1=ma,...,6=za
function dagVanWeek(datum: string): number {
  return new Date(datum).getDay()
}

// Is open dag? Di(2)–Zo(0), niet Ma(1)
function isOpenDag(datum: string): boolean {
  return dagVanWeek(datum) !== 1
}

// ── GET — beschikbare slots voor een datum (publiek) ──────────────────────────
// ?datum=YYYY-MM-DD  → array van beschikbare tijdstrings
// ?admin=1 + x-pin  → ook geblokkeerde slots teruggeven (voor beheerpaneel)
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url)
  const datum  = searchParams.get('datum') ?? ''
  const isAdmin = searchParams.get('admin') === '1'

  if (!isGeldigeDatum(datum))
    return NextResponse.json({ error: 'Ongeldige datum' }, { status: 400 })

  if (isAdmin) {
    const pinFout = checkPin(req)
    if (pinFout) return pinFout
  }

  if (!isOpenDag(datum))
    return NextResponse.json({ beschikbaar: [], gesloten: true })

  try {
    const [rows] = await getPool().query<RowDataPacket[]>(
      'SELECT tijdstip FROM geblokkeerde_slots WHERE datum = ?',
      [datum]
    )
    const geblokkeerd = new Set((rows as RowDataPacket[]).map((r) => r.tijdstip as string))

    const slots = alleSlots()

    // Voor vandaag: slots < nu + 30 min uitsluiten
    const vandaagStr = new Date().toISOString().slice(0, 10)
    let beschikbaar: string[]

    if (datum === vandaagStr) {
      const nu = Date.now() + 30 * 60_000
      const nuUur     = new Date(nu).getHours()
      const nuMinuten = new Date(nu).getMinutes()
      const nuMinTotaal = nuUur * 60 + nuMinuten

      // Naar boven afronden op 15 min
      const afgerond = Math.ceil(nuMinTotaal / 15) * 15
      beschikbaar = slots.filter((s) => {
        const [h, m] = s.split(':').map(Number)
        const slotMin = h * 60 + m
        return slotMin >= afgerond && !geblokkeerd.has(s)
      })
    } else {
      beschikbaar = slots.filter((s) => !geblokkeerd.has(s))
    }

    if (isAdmin) {
      return NextResponse.json({
        beschikbaar,
        geblokkeerd: Array.from(geblokkeerd),
        alleSlots:   slots,
        gesloten:    false,
      })
    }

    return NextResponse.json({ beschikbaar, gesloten: false })
  } catch (e) {
    console.error('[GET /api/slots]', e instanceof Error ? e.message : 'onbekende fout')
    return NextResponse.json({ error: 'Databasefout' }, { status: 500 })
  }
}

// ── POST — admin blokkeert een slot ──────────────────────────────────────────
export async function POST(req: NextRequest) {
  const pinFout = checkPin(req)
  if (pinFout) return pinFout

  let body: { datum?: unknown; tijdstip?: unknown }
  try { body = await req.json() }
  catch { return NextResponse.json({ error: 'Ongeldige aanvraag' }, { status: 400 }) }

  const datum    = typeof body.datum    === 'string' ? body.datum.trim()    : ''
  const tijdstip = typeof body.tijdstip === 'string' ? body.tijdstip.trim() : ''

  if (!isGeldigeDatum(datum) || !alleSlots().includes(tijdstip))
    return NextResponse.json({ error: 'Ongeldige datum of tijdstip' }, { status: 400 })

  try {
    await getPool().execute(
      'INSERT IGNORE INTO geblokkeerde_slots (datum, tijdstip) VALUES (?, ?)',
      [datum, tijdstip]
    )
    return NextResponse.json({ ok: true })
  } catch (e) {
    console.error('[POST /api/slots]', e instanceof Error ? e.message : 'onbekende fout')
    return NextResponse.json({ error: 'Databasefout' }, { status: 500 })
  }
}

// ── DELETE — admin deblokkeert een slot ───────────────────────────────────────
export async function DELETE(req: NextRequest) {
  const pinFout = checkPin(req)
  if (pinFout) return pinFout

  let body: { datum?: unknown; tijdstip?: unknown }
  try { body = await req.json() }
  catch { return NextResponse.json({ error: 'Ongeldige aanvraag' }, { status: 400 }) }

  const datum    = typeof body.datum    === 'string' ? body.datum.trim()    : ''
  const tijdstip = typeof body.tijdstip === 'string' ? body.tijdstip.trim() : ''

  if (!isGeldigeDatum(datum) || !tijdstip)
    return NextResponse.json({ error: 'Ongeldige datum of tijdstip' }, { status: 400 })

  try {
    await getPool().execute(
      'DELETE FROM geblokkeerde_slots WHERE datum = ? AND tijdstip = ?',
      [datum, tijdstip]
    )
    return NextResponse.json({ ok: true })
  } catch (e) {
    console.error('[DELETE /api/slots]', e instanceof Error ? e.message : 'onbekende fout')
    return NextResponse.json({ error: 'Databasefout' }, { status: 500 })
  }
}
