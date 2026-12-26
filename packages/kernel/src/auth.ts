/**
 * ShiVi Verified OIDC/JWT Session Verifier (zero extra deps — uses Node built-in crypto).
 * Enforces issuer, audience, expiry, signature, active membership, revocation, and explicit tenant binding.
 */

import * as crypto from 'node:crypto';
import { Classification } from './action-matrix.js';

export interface VerifiedPrincipal {
  principalId: string;
  tenantId: string;
  email: string;
  roles: string[];
  classificationCeiling: Classification;
  region: string;
  sessionId: string;
  tokenExpiresAt: number;
}

export interface MembershipRecord {
  tenantId: string;
  principalId: string;
  email: string;
  roles: string[];
  classificationCeiling: Classification;
  region: string;
  active: boolean;
}

export interface OidcVerifierConfig {
  issuer: string;
  audience: string;
  publicKeyPem: string;
  clockSkewSeconds?: number;
  lookupMembership: (tenantId: string, principalId: string) => MembershipRecord | undefined;
  isSessionRevoked: (sessionId: string) => boolean;
}

export class AuthError extends Error {
  public readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
  }
}

function base64UrlDecode(input: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) {
    throw new AuthError('INVALID_TOKEN', 'JWT segment contains invalid base64url characters.');
  }
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

/**
 * Local test issuer helper (generates an RS256 keypair and signs verifiable JWTs).
 * Never used for real production identity.
 */
export function createLocalOidcIssuer(issuer: string, audience: string) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

  function signToken(claims: {
    sub: string;
    tenant_id: string;
    email: string;
    sid: string;
    ttlSeconds?: number;
    nowSeconds?: number;
  }): string {
    const now = claims.nowSeconds ?? Math.floor(Date.now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT' };
    const payload = {
      iss: issuer,
      aud: audience,
      sub: claims.sub,
      tenant_id: claims.tenant_id,
      email: claims.email,
      sid: claims.sid,
      iat: now,
      exp: now + (claims.ttlSeconds ?? 3600),
    };
    const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
    const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput), privateKey);
    return `${signingInput}.${base64UrlEncode(signature)}`;
  }

  return { issuer, audience, publicKeyPem, signToken };
}

export function verifyBearerToken(
  authorizationHeader: string | undefined,
  config: OidcVerifierConfig,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): VerifiedPrincipal {
  if (!authorizationHeader || !authorizationHeader.startsWith('Bearer ')) {
    throw new AuthError('UNAUTHENTICATED', 'Missing or malformed Bearer Authorization header.');
  }

  const token = authorizationHeader.slice('Bearer '.length).trim();
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new AuthError('INVALID_TOKEN', 'Malformed JWT structure.');
  }

  const [headerB64, payloadB64, sigB64] = parts;
  let header: { alg?: string };
  let payload: {
    iss?: string;
    aud?: string | string[];
    sub?: string;
    tenant_id?: string;
    email?: string;
    sid?: string;
    iat?: number;
    exp?: number;
    nbf?: number;
  };

  try {
    header = JSON.parse(base64UrlDecode(headerB64).toString('utf8'));
    payload = JSON.parse(base64UrlDecode(payloadB64).toString('utf8'));
  } catch (err) {
    if (err instanceof AuthError) throw err;
    throw new AuthError('INVALID_TOKEN', 'JWT header or payload is not valid JSON.');
  }

  if (header.alg !== 'RS256') {
    throw new AuthError('UNSUPPORTED_ALG', `Unsupported JWT algorithm '${String(header.alg)}'.`);
  }

  const signingInput = `${headerB64}.${payloadB64}`;
  let validSig = false;
  try {
    validSig = crypto.verify(
      'RSA-SHA256',
      Buffer.from(signingInput),
      config.publicKeyPem,
      base64UrlDecode(sigB64)
    );
  } catch {
    throw new AuthError('INVALID_SIGNATURE', 'JWT signature verification failed.');
  }
  if (!validSig) {
    throw new AuthError('INVALID_SIGNATURE', 'JWT signature verification failed.');
  }

  if (payload.iss !== config.issuer) {
    throw new AuthError('INVALID_ISSUER', 'JWT issuer mismatch.');
  }

  const audMatch = Array.isArray(payload.aud)
    ? payload.aud.includes(config.audience)
    : payload.aud === config.audience;
  if (!audMatch) {
    throw new AuthError('INVALID_AUDIENCE', 'JWT audience mismatch.');
  }

  const skew = config.clockSkewSeconds ?? 30;
  if (typeof payload.exp !== 'number' || payload.exp + skew <= nowSeconds) {
    throw new AuthError('TOKEN_EXPIRED', 'JWT token has expired.');
  }
  if (typeof payload.iat === 'number' && payload.iat > payload.exp) {
    throw new AuthError('INVALID_CLAIMS', 'JWT iat cannot exceed exp.');
  }
  if (typeof payload.nbf === 'number' && payload.nbf - skew > nowSeconds) {
    throw new AuthError('TOKEN_NOT_YET_VALID', 'JWT token is not yet valid.');
  }

  if (!payload.sub || !payload.tenant_id || !payload.sid) {
    throw new AuthError('MISSING_CLAIMS', 'JWT missing required sub, tenant_id, or sid claim.');
  }

  if (config.isSessionRevoked(payload.sid)) {
    throw new AuthError('SESSION_REVOKED', 'Session has been revoked.');
  }

  // Server-derived authority from organization membership (never trust role claims from client)
  const membership = config.lookupMembership(payload.tenant_id, payload.sub);
  if (!membership || !membership.active) {
    throw new AuthError('MEMBERSHIP_DENIED', 'Principal is not an active member of the requested tenant.');
  }

  return {
    principalId: membership.principalId,
    tenantId: membership.tenantId,
    email: membership.email,
    roles: [...membership.roles],
    classificationCeiling: membership.classificationCeiling,
    region: membership.region,
    sessionId: payload.sid,
    tokenExpiresAt: payload.exp,
  };
}
