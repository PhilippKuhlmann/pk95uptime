// What the monitor form edits, as plain data: no DOM and no React, so server/web-groups.test.ts can
// run it directly.

import type { DnsRecordType, MonitorDetail, MonitorSummary, MonitorType } from '../../../shared/api.ts';

/**
 * The live summary is always newer than the fetched detail, which is only fetched again after the
 * next check. Whatever acts on a monitor has to start from this, or it brings back old values.
 */
export function liveMonitor(detail: MonitorDetail, summary: MonitorSummary | null): MonitorDetail {
  return { ...detail, ...summary };
}

/** Every field of every type lives here, so switching type back and forth loses nothing. */
export type Draft = {
  type: MonitorType;
  name: string;
  group: string;
  intervalSeconds: number;
  timeoutSeconds: string;
  retries: string;
  retryIntervalSeconds: string;
  url: string;
  method: 'GET' | 'HEAD';
  acceptedStatus: string;
  keyword: string;
  keywordInverted: boolean;
  followRedirects: boolean;
  ignoreTlsErrors: boolean;
  certWarnDays: string;
  host: string;
  port: string;
  certPort: string;
  recordType: DnsRecordType;
  expected: string;
  resolver: string;
  graceSeconds: string;
  warnDays: string;
  channelIds: string[];
};

export function emptyDraft(): Draft {
  return {
    type: 'http',
    name: '',
    group: '',
    intervalSeconds: 60,
    timeoutSeconds: '10',
    retries: '1',
    retryIntervalSeconds: '20',
    url: '',
    method: 'GET',
    acceptedStatus: '200-299',
    keyword: '',
    keywordInverted: false,
    followRedirects: true,
    ignoreTlsErrors: false,
    certWarnDays: '14',
    host: '',
    port: '',
    certPort: '443',
    recordType: 'A',
    expected: '',
    resolver: '',
    graceSeconds: '60',
    warnDays: '14',
    channelIds: [],
  };
}

export function draftFrom(monitor: MonitorDetail): Draft {
  const draft = emptyDraft();
  draft.type = monitor.type;
  draft.name = monitor.name;
  draft.group = monitor.group;
  draft.intervalSeconds = monitor.intervalSeconds;
  draft.timeoutSeconds = String(monitor.timeoutSeconds);
  draft.retries = String(monitor.retries);
  draft.retryIntervalSeconds = String(monitor.retryIntervalSeconds);
  draft.channelIds = monitor.channelIds;
  const config = monitor.config;
  switch (config.type) {
    case 'http':
      draft.url = config.url;
      draft.method = config.method;
      draft.acceptedStatus = config.acceptedStatus;
      draft.keyword = config.keyword ?? '';
      draft.keywordInverted = config.keywordInverted ?? false;
      draft.followRedirects = config.followRedirects;
      draft.ignoreTlsErrors = config.ignoreTlsErrors;
      draft.certWarnDays = String(config.certWarnDays);
      break;
    case 'tcp':
      draft.host = config.host;
      draft.port = String(config.port);
      break;
    case 'ping':
      draft.host = config.host;
      break;
    case 'dns':
      draft.host = config.host;
      draft.recordType = config.recordType;
      draft.expected = config.expected ?? '';
      draft.resolver = config.resolver ?? '';
      break;
    case 'push':
      draft.graceSeconds = String(config.graceSeconds);
      break;
    case 'certificate':
      draft.host = config.host;
      draft.certPort = String(config.port);
      draft.warnDays = String(config.warnDays);
      break;
  }
  return draft;
}
