import type { TelegramChat, TelegramChatsInput } from '../../../shared/api.ts';
import type {
  AuthState,
  Channel,
  ChannelInput,
  CheckResult,
  GroupRenameInput,
  GroupRenameResult,
  HistoryPoint,
  HistoryRange,
  Incident,
  LoginInput,
  MonitorDetail,
  MonitorInput,
  MonitorSummary,
  MonitorTestInput,
  PasswordChangeInput,
  SetupInput,
  StatusPageConfig,
  StatusPageInput,
} from '../../../shared/api.ts';
import { request } from '../lib/http.ts';

type Ok = { ok: true };
const path = (id: string) => `/api/monitors/${encodeURIComponent(id)}`;
const channelPath = (id: string) => `/api/channels/${encodeURIComponent(id)}`;
const statusPagePath = (id: string) => `/api/status-pages/${encodeURIComponent(id)}`;

export const api = {
  auth: {
    state: () => request<AuthState>('GET', '/api/auth/state'),
    setup: (body: SetupInput) => request<AuthState>('POST', '/api/auth/setup', { body }),
    login: (body: LoginInput) => request<AuthState>('POST', '/api/auth/login', { body }),
    logout: () => request<Ok>('POST', '/api/auth/logout'),
    changePassword: (body: PasswordChangeInput) => request<Ok>('POST', '/api/auth/password', { body }),
  },
  monitors: {
    list: () => request<MonitorSummary[]>('GET', '/api/monitors'),
    get: (id: string, signal?: AbortSignal) => request<MonitorDetail>('GET', path(id), { signal }),
    create: (body: MonitorInput) => request<MonitorDetail>('POST', '/api/monitors', { body }),
    update: (id: string, body: MonitorInput) => request<MonitorDetail>('PUT', path(id), { body }),
    remove: (id: string) => request<Ok>('DELETE', path(id)),
    test: (body: MonitorTestInput) => request<CheckResult>('POST', '/api/monitors/test', { body }),
    renameGroup: (body: GroupRenameInput) => request<GroupRenameResult>('POST', '/api/monitors/groups/rename', { body }),
    pause: (id: string) => request<MonitorDetail>('POST', `${path(id)}/pause`),
    resume: (id: string) => request<MonitorDetail>('POST', `${path(id)}/resume`),
    checkNow: (id: string) => request<MonitorDetail>('POST', `${path(id)}/check-now`),
    history: (id: string, range: HistoryRange, signal?: AbortSignal) =>
      request<HistoryPoint[]>('GET', `${path(id)}/history?range=${range}`, { signal }),
    incidents: (id: string, signal?: AbortSignal) =>
      request<Incident[]>('GET', `${path(id)}/incidents?limit=50`, { signal }),
  },
  channels: {
    list: () => request<Channel[]>('GET', '/api/channels'),
    create: (body: ChannelInput) => request<Channel>('POST', '/api/channels', { body }),
    update: (id: string, body: ChannelInput) => request<Channel>('PUT', channelPath(id), { body }),
    remove: (id: string) => request<Ok>('DELETE', channelPath(id)),
    test: (id: string) => request<Channel>('POST', `${channelPath(id)}/test`),
    telegramChats: (body: TelegramChatsInput) => request<TelegramChat[]>('POST', '/api/channels/telegram/chats', { body }),
  },
  statusPages: {
    list: () => request<StatusPageConfig[]>('GET', '/api/status-pages'),
    get: (id: string) => request<StatusPageConfig>('GET', statusPagePath(id)),
    create: (body: StatusPageInput) => request<StatusPageConfig>('POST', '/api/status-pages', { body }),
    update: (id: string, body: StatusPageInput) => request<StatusPageConfig>('PUT', statusPagePath(id), { body }),
    remove: (id: string) => request<Ok>('DELETE', statusPagePath(id)),
  },
};
