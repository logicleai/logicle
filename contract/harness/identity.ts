import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'

const sha256 = (value: string) => crypto.createHash('sha256').update(value)

/** A throwaway key pair, generated per run so that no private key is committed. */
export const createCertificate = (names = ['localhost']) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'logicle-contract-tls-'))
  const certificatePath = path.join(directory, 'cert.pem')
  const keyPath = path.join(directory, 'key.pem')
  execFileSync(
    'openssl',
    [
      ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${names[0]}`],
      ...['-addext', `subjectAltName=${names.map((name) => `DNS:${name}`)}`, '-keyout', keyPath, '-out', certificatePath],
    ],
    { stdio: 'ignore' }
  )
  return {
    certificatePath,
    certificate: readFileSync(certificatePath, 'utf8'),
    key: readFileSync(keyPath, 'utf8'),
    dispose: () => rmSync(directory, { recursive: true, force: true }),
  }
}

export type Certificate = ReturnType<typeof createCertificate>

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

/** An OpenID provider that knows one user and accepts any authorization code. */
export const startOidcProvider = async (tls: Certificate, clientId: string) => {
  const tokenRequests: Record<string, string>[] = []
  const authorizations: (string | undefined)[] = []
  let authenticationMethods: string[] | undefined
  let claims: Record<string, unknown> = {}
  let origin = ''
  const server = https.createServer({ cert: tls.certificate, key: tls.key }, async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const reply = (value: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    if (req.url === '/.well-known/openid-configuration') {
      return reply({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        jwks_uri: `${origin}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: authenticationMethods,
      })
    }
    if (req.url === '/jwks') {
      const jwk = crypto.createPublicKey(tls.certificate).export({ format: 'jwk' })
      return reply({ keys: [{ ...jwk, kid: 'contract', alg: 'RS256', use: 'sig' }] })
    }
    if (req.url === '/token') {
      const body = Buffer.concat(chunks).toString('utf8')
      authorizations.push(req.headers.authorization)
      tokenRequests.push(Object.fromEntries(new URLSearchParams(body)))
      const now = Math.floor(Date.now() / 1000)
      const unsigned = `${encode({ alg: 'RS256', kid: 'contract', typ: 'JWT' })}.${encode({
        iss: origin,
        aud: clientId,
        iat: now,
        exp: now + 300,
        ...claims,
      })}`
      const signature = crypto.sign('sha256', Buffer.from(unsigned), tls.key).toString('base64url')
      return reply({
        access_token: 'access',
        token_type: 'Bearer',
        expires_in: 300,
        id_token: `${unsigned}.${signature}`,
      })
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `https://localhost:${(server.address() as AddressInfo).port}`
  return {
    origin,
    tokenRequests,
    /** The `Authorization` header of each request of a token. */
    authorizations,
    /** How a client can prove who it is. Undefined when the provider does not say. */
    setAuthenticationMethods: (value: string[] | undefined) => {
      authenticationMethods = value
    },
    setClaims: (value: Record<string, unknown>) => {
      claims = value
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

const SAML_ISSUER = 'https://idp.example.com/metadata'

export const samlMetadata = (tls: Certificate) => {
  const body = tls.certificate.replace(/-----[^-]+-----|\s/g, '')
  return `<?xml version="1.0" encoding="UTF-8"?>
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${SAML_ISSUER}">
  <md:IDPSSODescriptor WantAuthnRequestsSigned="false" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <md:KeyDescriptor use="signing">
      <ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
        <ds:X509Data><ds:X509Certificate>${body}</ds:X509Certificate></ds:X509Data>
      </ds:KeyInfo>
    </md:KeyDescriptor>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.example.com/sso"/>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://idp.example.com/sso"/>
  </md:IDPSSODescriptor>
</md:EntityDescriptor>`
}

/**
 * A signed SAML response. Every signed element is written in exclusive
 * canonical form already, so signing it needs no XML canonicalizer.
 */
export const signSamlResponse = (
  tls: Certificate,
  options: {
    origin: string
    email: string
    audience?: string
    /** Replace the one attribute normally sent, the email. */
    attributes?: Record<string, string>
  }
) => {
  const at = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString()
  const acs = `${options.origin}/api/oauth/saml`
  const assertionId = `_${crypto.randomUUID()}`
  const open = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${assertionId}" IssueInstant="${at(
    0
  )}" Version="2.0"><saml:Issuer>${SAML_ISSUER}</saml:Issuer>`
  const rest = [
    '<saml:Subject>',
    `<saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${options.email}</saml:NameID>`,
    '<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">',
    `<saml:SubjectConfirmationData NotOnOrAfter="${at(
      300_000
    )}" Recipient="${acs}"></saml:SubjectConfirmationData>`,
    '</saml:SubjectConfirmation></saml:Subject>',
    `<saml:Conditions NotBefore="${at(-60_000)}" NotOnOrAfter="${at(300_000)}">`,
    `<saml:AudienceRestriction><saml:Audience>${
      options.audience ?? options.origin
    }</saml:Audience></saml:AudienceRestriction>`,
    '</saml:Conditions>',
    `<saml:AuthnStatement AuthnInstant="${at(0)}"><saml:AuthnContext>`,
    '<saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef>',
    '</saml:AuthnContext></saml:AuthnStatement>',
    '<saml:AttributeStatement>',
    ...Object.entries(options.attributes ?? { email: options.email }).map(
      ([name, value]) =>
        `<saml:Attribute Name="${name}"><saml:AttributeValue>${value}</saml:AttributeValue></saml:Attribute>`
    ),
    '</saml:AttributeStatement>',
    '</saml:Assertion>',
  ].join('')
  const signedInfo = [
    '<ds:SignedInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#">',
    '<ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:CanonicalizationMethod>',
    '<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"></ds:SignatureMethod>',
    `<ds:Reference URI="#${assertionId}"><ds:Transforms>`,
    '<ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"></ds:Transform>',
    '<ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:Transform>',
    '</ds:Transforms><ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></ds:DigestMethod>',
    `<ds:DigestValue>${sha256(open + rest).digest('base64')}</ds:DigestValue>`,
    '</ds:Reference></ds:SignedInfo>',
  ].join('')
  const signature = crypto.sign('sha256', Buffer.from(signedInfo), tls.key).toString('base64')
  const signed = `${open}<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#">${signedInfo}<ds:SignatureValue>${signature}</ds:SignatureValue></ds:Signature>${rest}`
  const response = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" Destination="${acs}" ID="_${crypto.randomUUID()}" IssueInstant="${at(
    0
  )}" Version="2.0"><saml:Issuer xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">${SAML_ISSUER}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"></samlp:StatusCode></samlp:Status>${signed}</samlp:Response>`
  return Buffer.from(response).toString('base64')
}
