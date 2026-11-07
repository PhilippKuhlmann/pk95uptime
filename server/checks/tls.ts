import tls from 'node:tls';
import { clean, daysUntil } from '../format.ts';

export type CertInspection = {
  /** Expiry date, null when the server sent no readable certificate. */
  expiresAt: number | null;
  /** German description of why the certificate is not acceptable, or null. */
  problem: string | null;
};

const UNTRUSTED_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_UNTRUSTED',
  'CERT_REVOKED',
  'CERT_CHAIN_TOO_LONG',
  'INVALID_CA',
]);

function parseDate(value: string | undefined): number | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

/**
 * Judges the certificate of an established connection opened with
 * rejectUnauthorized: false. The order matters: OpenSSL reports one error only, and
 * "abgelaufen" or "falscher Host" tell the operator more than "nicht vertrauenswürdig".
 */
export function inspectCertificate(socket: tls.TLSSocket, host: string, now: number): CertInspection {
  const cert = socket.getPeerCertificate();
  if (!cert || Object.keys(cert).length === 0) {
    return { expiresAt: null, problem: 'Server hat kein Zertifikat geliefert' };
  }

  const expiresAt = parseDate(cert.valid_to);
  const validFrom = parseDate(cert.valid_from);

  if (expiresAt !== null && expiresAt <= now) {
    return { expiresAt, problem: 'Zertifikat ist abgelaufen' };
  }
  if (validFrom !== null && validFrom > now) {
    return { expiresAt, problem: 'Zertifikat ist noch nicht gültig' };
  }
  if (tls.checkServerIdentity(host, cert)) {
    return { expiresAt, problem: `Zertifikat ist nicht für ${clean(host, 100)} ausgestellt` };
  }
  if (!socket.authorized) {
    const code = String(socket.authorizationError ?? '');
    const detail = UNTRUSTED_CODES.has(code) ? '' : ` (${clean(code, 60)})`;
    return { expiresAt, problem: `Zertifikat ist nicht vertrauenswürdig${detail}` };
  }
  return { expiresAt, problem: null };
}

export function expiryMessage(daysLeft: number): string {
  if (daysLeft < 0) return 'Zertifikat ist abgelaufen';
  if (daysLeft === 0) return 'Zertifikat läuft heute ab';
  if (daysLeft === 1) return 'Zertifikat läuft in 1 Tag ab';
  return `Zertifikat läuft in ${daysLeft} Tagen ab`;
}

export function shouldWarn(expiresAt: number | null, warnDays: number, now: number): boolean {
  return warnDays > 0 && expiresAt !== null && daysUntil(expiresAt, now) <= warnDays;
}
