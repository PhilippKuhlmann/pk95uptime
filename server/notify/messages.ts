import { clean, formatDuration } from '../format.ts';
import { certHost, parseConfig, type MonitorRow } from '../monitors.ts';
import type { Alert } from '../state.ts';

export type OutgoingMessage = {
  /** One line of plain text. Each channel escapes it for its own format. */
  text: string;
  subject: string;
};

function expiringText(host: string, daysLeft: number | null): string {
  if (daysLeft === null) return `🟠 Zertifikat von ${host} läuft bald ab`;
  if (daysLeft < 0) return `🟠 Zertifikat von ${host} ist abgelaufen`;
  if (daysLeft === 0) return `🟠 Zertifikat von ${host} läuft heute ab`;
  if (daysLeft === 1) return `🟠 Zertifikat von ${host} läuft in 1 Tag ab`;
  return `🟠 Zertifikat von ${host} läuft in ${daysLeft} Tagen ab`;
}

export function alertMessage(monitor: MonitorRow, alert: Alert): OutgoingMessage {
  const name = clean(monitor.name, 100);
  let text: string;
  switch (alert.kind) {
    case 'down':
      text = `🔴 ${name} ist ausgefallen: ${clean(alert.message, 300)}`;
      break;
    case 'recovered':
      text = `🟢 ${name} ist wieder erreichbar, Ausfalldauer ${formatDuration(alert.durationMs)}`;
      break;
    case 'cert-expiring':
      text = expiringText(clean(certHost(parseConfig(monitor), name), 100), alert.daysLeft);
      break;
    case 'cert-renewed':
      text = `🟢 Zertifikat von ${clean(certHost(parseConfig(monitor), name), 100)} wurde erneuert`;
      break;
  }
  return { text, subject: clean(text, 200) };
}

export function testMessage(channelName: string): OutgoingMessage {
  const text = `🔔 Testnachricht von PK95 Uptime: Der Kanal „${clean(channelName, 100)}“ funktioniert.`;
  return { text, subject: 'Testnachricht von PK95 Uptime' };
}
