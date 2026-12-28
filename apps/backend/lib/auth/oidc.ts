import { IronSession, SessionOptions, getIronSession } from 'iron-session'
import * as client from 'openid-client'
import * as dto from '@/types/dto'
import env from '@/lib/env'
import { type MutableCookieStore } from '@/lib/http/cookies'

export interface SessionData {
  idp: string
  code_verifier?: string
  state?: string
}

export const sessionOptions: SessionOptions = {
  password: env.nextAuth.secret,
  cookieName: 'sso_flow_session',
  cookieOptions: {
    secure: env.appUrl.startsWith('https'),
    // Needs to flow on IdP POST/redirects (SAML/OIDC), so allow cross-site with Secure
    sameSite: 'none',
  },
  // Short-lived cookie to hold PKCE/state; refreshed on each init
  ttl: 15 * 60, // 15 minutes
}

export async function getSsoFlowSession(
  cookies: MutableCookieStore
): Promise<IronSession<SessionData>> {
  return await getIronSession<SessionData>(cookies as any, sessionOptions)
}

/**
 * Proves to the provider who is asking for a token. Without a secret this is a
 * public client, protected by PKCE alone.
 */
const authenticateClient = (secret: string): client.ClientAuth => {
  if (!secret) return client.None()
  const post = client.ClientSecretPost(secret)
  const basic = client.ClientSecretBasic(secret)
  return (server, ...rest) => {
    // A provider that does not say what it accepts has to accept the header.
    const methods = server.token_endpoint_auth_methods_supported ?? ['client_secret_basic']
    if (methods.includes('client_secret_post')) return post(server, ...rest)
    if (methods.includes('client_secret_basic')) return basic(server, ...rest)
    return client.None()(server, ...rest)
  }
}

export async function getClientConfig(idp: dto.OIDCConfig) {
  return await client.discovery(
    new URL(idp.discoveryUrl),
    idp.clientId,
    undefined,
    authenticateClient(idp.clientSecret)
  )
}
