import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'

export const dynamic = 'force-dynamic'

// GET /api/keep-alive - called by the Vercel crons in vercel.json.
// Runs a real query so Supabase's free plan sees database activity and does not
// pause the project. Reachable without login (see middleware.ts), so it must
// never return any data. Set CRON_SECRET in Vercel to accept only Vercel Cron.
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET
  if (secret && request.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    await prisma.workspace.findFirst({ select: { id: true } })
    return NextResponse.json({ ok: true })
  } catch (error) {
    console.error('Keep-alive query failed:', error)
    return NextResponse.json({ ok: false }, { status: 500 })
  }
}
