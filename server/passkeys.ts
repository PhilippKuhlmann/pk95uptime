import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';

/**
 * Passkeys of the one interface user, as in PK95 Core (ui-kit/README.md → Passkeys): discoverable
 * credentials, userVerification preferred, attestation none. Origin, rp id, challenge and the
 * signature counter are checked by SimpleWebAuthn. Keys, challenges and credentials are never logged.
 */

export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_CHALLENGES = 10_000;
export const PASSKEY_NAME_MAX = 60;

/** Names of common passkey providers by AAGUID; anything else shows no name. */
const AUTHENTICATORS: Record<string, string> = {
  'fbfc3007-154e-4ecc-8c0b-6e020557d7bd': 'iCloud-Schlüsselbund',
  'dd4ec289-e01d-41c9-bb89-70fa845d4bf2': 'iCloud-Schlüsselbund',
  'ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4': 'Google Passwortmanager',
  'adce0002-35bc-c60a-648b-0b25f1f05503': 'Chrome auf dem Mac',
  '08987058-cadc-4b81-b6e1-30de50dcbe96': 'Windows Hello',
  '9ddd1817-af5a-4672-a2b9-3e3dd95000a9': 'Windows Hello',
  '6028b017-b1d4-4c02-b4b3-afcdafc96bb2': 'Windows Hello',
  'bada5566-a7aa-401f-bd96-45619a55120d': '1Password',
  'd548826e-79b4-db40-a3d8-11116f7e8349': 'Bitwarden',
  '531126d6-e717-415c-9320-3d9aa6981239': 'Dashlane',
  '50726f74-6f6e-5061-7373-50726f746f6e': 'Proton Pass',
  '0ea242b4-43c4-4a1b-8b17-dd6d0b6baec6': 'Keeper',
  '53414d53-554e-4700-0000-000000000000': 'Samsung Pass',
  'cb69481e-8ff7-4039-93ec-0a2729a154a8': 'YubiKey 5',
  'ee882879-721c-4913-9775-3dfcce97072a': 'YubiKey 5',
  'fa2b99dc-9e39-4257-8f92-4a30d23c4118': 'YubiKey 5',
};

export function authenticatorName(aaguid: string): string {
  return AUTHENTICATORS[aaguid.toLowerCase()] ?? '';
}

/** Single-use challenges that expire after 5 minutes. Kept in memory: a restart only voids open ceremonies. */
export class ChallengeStore {
  private readonly entries = new Map<string, { challenge: string; expiresAt: number }>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  put(key: string, challenge: string): void {
    const now = this.now();
    if (this.entries.size >= MAX_CHALLENGES) {
      for (const [k, v] of this.entries) if (v.expiresAt <= now) this.entries.delete(k);
      // Still full: drop the oldest, so the store never grows without bound.
      if (this.entries.size >= MAX_CHALLENGES) this.entries.delete(this.entries.keys().next().value as string);
    }
    this.entries.delete(key);
    this.entries.set(key, { challenge, expiresAt: now + CHALLENGE_TTL_MS });
  }

  /** Returns the challenge once; afterwards, or after 5 minutes, it is gone. */
  take(key: string): string | null {
    const entry = this.entries.get(key);
    this.entries.delete(key);
    if (!entry || entry.expiresAt <= this.now()) return null;
    return entry.challenge;
  }
}

export type PasskeyItem = { id: string; name: string; authenticator: string; created_at: number; last_used_at: number };

type PasskeyRow = {
  id: string;
  user_id: string;
  public_key: Uint8Array;
  counter: number;
  transports: string;
  aaguid: string;
  name: string;
  created_at: number;
  last_used_at: number;
};

export class PasskeyError extends Error {}

export type RelyingParty = { origin: string; rpId: string; name: string };

const seconds = (ms: number): number => Math.floor(ms / 1000);

function parseTransports(raw: string): AuthenticatorTransport[] {
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? (value.filter((t) => typeof t === 'string') as AuthenticatorTransport[]) : [];
  } catch {
    return [];
  }
}

export class PasskeyService {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  list(userId: string): PasskeyItem[] {
    const rows = this.db.prepare('SELECT * FROM passkeys WHERE user_id = ? ORDER BY created_at, id').all(userId) as unknown as PasskeyRow[];
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      authenticator: authenticatorName(row.aaguid),
      created_at: seconds(row.created_at),
      last_used_at: row.last_used_at ? seconds(row.last_used_at) : 0,
    }));
  }

  delete(userId: string, id: string): boolean {
    return this.db.prepare('DELETE FROM passkeys WHERE id = ? AND user_id = ?').run(id, userId).changes > 0;
  }

  /** A stable random user handle, created on first use. */
  private userHandle(userId: string): string {
    const row = this.db.prepare('SELECT webauthn_user_id FROM users WHERE id = ?').get(userId) as { webauthn_user_id: string | null } | undefined;
    if (row?.webauthn_user_id) return row.webauthn_user_id;
    const handle = randomBytes(32).toString('base64url');
    this.db.prepare('UPDATE users SET webauthn_user_id = ? WHERE id = ? AND webauthn_user_id IS NULL').run(handle, userId);
    return (this.db.prepare('SELECT webauthn_user_id FROM users WHERE id = ?').get(userId) as { webauthn_user_id: string }).webauthn_user_id;
  }

  async registrationOptions(rp: RelyingParty, userId: string, username: string): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const existing = this.db.prepare('SELECT id, transports FROM passkeys WHERE user_id = ?').all(userId) as { id: string; transports: string }[];
    return generateRegistrationOptions({
      rpName: rp.name,
      rpID: rp.rpId,
      userName: username,
      userDisplayName: username,
      userID: new Uint8Array(Buffer.from(this.userHandle(userId), 'base64url')),
      attestationType: 'none',
      excludeCredentials: existing.map((row) => ({ id: row.id, transports: parseTransports(row.transports) })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
    });
  }

  async register(rp: RelyingParty, userId: string, name: string, response: RegistrationResponseJSON, challenge: string): Promise<PasskeyItem> {
    const failed = 'Der Passkey ließ sich nicht anlegen. Bitte versuche es noch einmal.';
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.rpId,
        requireUserVerification: false,
      });
    } catch {
      throw new PasskeyError(failed);
    }
    if (!verification.verified) throw new PasskeyError(failed);
    const { credential, aaguid } = verification.registrationInfo;
    if (this.db.prepare('SELECT 1 FROM passkeys WHERE id = ?').get(credential.id)) {
      throw new PasskeyError('Auf diesem Gerät gibt es schon einen Passkey für dein Konto.');
    }
    const now = this.now();
    this.db
      .prepare(
        'INSERT INTO passkeys (id, user_id, public_key, counter, transports, aaguid, name, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)',
      )
      .run(credential.id, userId, credential.publicKey, credential.counter, JSON.stringify(credential.transports ?? []), aaguid, name, now);
    return { id: credential.id, name, authenticator: authenticatorName(aaguid), created_at: seconds(now), last_used_at: 0 };
  }

  async authenticationOptions(rp: RelyingParty): Promise<PublicKeyCredentialRequestOptionsJSON> {
    return generateAuthenticationOptions({ rpID: rp.rpId, allowCredentials: [], userVerification: 'preferred' });
  }

  /** Returns the user id of a valid assertion, otherwise throws PasskeyError. */
  async authenticate(rp: RelyingParty, response: AuthenticationResponseJSON, challenge: string): Promise<string> {
    const unknown = 'Dieser Passkey gilt hier nicht (mehr). Melde dich mit deinem Passwort an und lege ihn neu an.';
    const failed = 'Der Passkey ließ sich nicht prüfen. Bitte versuche es noch einmal.';
    const row = this.db.prepare('SELECT * FROM passkeys WHERE id = ?').get(response.id) as unknown as PasskeyRow | undefined;
    if (!row) throw new PasskeyError(unknown);
    const handle = response.response?.userHandle;
    if (handle !== undefined && handle !== this.userHandle(row.user_id)) throw new PasskeyError(unknown);
    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.rpId,
        credential: { id: row.id, publicKey: new Uint8Array(row.public_key), counter: row.counter, transports: parseTransports(row.transports) },
        requireUserVerification: false,
      });
    } catch {
      throw new PasskeyError(failed);
    }
    if (!verification.verified) throw new PasskeyError(failed);
    this.db
      .prepare('UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?')
      .run(verification.authenticationInfo.newCounter, this.now(), row.id);
    return row.user_id;
  }
}
