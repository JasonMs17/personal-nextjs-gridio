import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'
import { createMiddlewareClient } from '@supabase/auth-helpers-nextjs'

export async function middleware(req: NextRequest) {
  const res = NextResponse.next()
  const pathname = req.nextUrl.pathname
  const isApiRoute = pathname === '/api' || pathname.startsWith('/api/')

  // Called by Vercel Cron, which has no user session. Returns no data.
  if (pathname === '/api/keep-alive') return res

  try {
    const supabase = createMiddlewareClient({ req, res })

    // getUser() verifies the token with Supabase. getSession() only reads the
    // cookie, which a client can forge, so it must not be used to grant access.
    const {
      data: { user }
    } = await supabase.auth.getUser()

    // API clients get a 401 instead of a redirect to the login page
    if (isApiRoute) {
      return user ? res : unauthorized()
    }

    const isAuthRoute = pathname.startsWith('/login')

    // Redirect unauthenticated users to login
    if (!user && !isAuthRoute) {
      const redirectUrl = req.nextUrl.clone()
      redirectUrl.pathname = '/login'
      redirectUrl.searchParams.set('redirectedFrom', pathname)
      return NextResponse.redirect(redirectUrl)
    }

    // Prevent logged-in users from visiting login
    if (user && isAuthRoute) {
      return NextResponse.redirect(new URL('/', req.url))
    }

    return res
  } catch (error) {
    console.error('Middleware error:', error)
    // Never expose data when the check itself fails
    if (isApiRoute) return unauthorized()
    // Pages hold no data themselves; let them through to avoid redirect loops
    return res
  }
}

const unauthorized = () => NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

export const config = {
  matcher: [
    // Match all paths except:
    '/((?!_next/static|_next/image|favicon.ico|public|.well-known).*)',
  ]
}
