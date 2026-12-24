// PK95 Uptime: what only Uptime does, in plain JS on top of pk95-ui.js (PK95 Design), which brings
// dialogs, confirm, toast, tables, charts, dropdowns and the connection notice. The pages render on
// the server from the API; actions call /api/* with the session cookie and the CSRF token, then reload
// the page part [data-page] (swap) and show a message. The live stream /api/events refreshes pages
// with data-live, never while a dialog is open or a form has unsaved input.
(() => {
    'use strict';

    const $ = (sel, root = document) => root.querySelector(sel);
    const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
    const ui = () => window.pk95ui;
    const toast = (kind, text) => ui().toast(kind, text);
    const int = (v) => (/^-?\d+$/.test(String(v).trim()) ? parseInt(String(v).trim(), 10) : String(v).trim());

    // ------------------------------------------------------------------ the API

    class ApiError extends Error {
        constructor(status, message, data) {
            super(message);
            this.status = status;
            this.data = data;
        }
    }

    const csrf = () => $('meta[name="csrf-token"]')?.content || '';

    // api: JSON in and out. Without a connection the design's notice appears; an expired session
    // (401) goes to the login, or with unsaved input shows a notice (loggedOut). Signed in again in
    // another tab, a refused write fetches the new CSRF token and is sent once more.
    async function api(path, { method = 'GET', body, again = false, quiet = false } = {}) {
        const headers = { Accept: 'application/json', 'X-CSRF-Token': csrf() };
        // every write is JSON, also one without a body: the API refuses other types
        if (method !== 'GET' && method !== 'HEAD') headers['Content-Type'] = 'application/json';
        let res;
        try {
            res = await fetch(path, { method, credentials: 'same-origin', headers, body: body === undefined ? undefined : JSON.stringify(body) });
        } catch {
            ui().checkConnection();
            throw new ApiError(0, 'PK95 Uptime ist gerade nicht erreichbar. Deine Eingaben bleiben stehen.');
        }
        const text = await res.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = text; }
        if (res.status === 401 && !quiet && !path.startsWith('/api/auth/login') && !path.startsWith('/api/auth/setup') && !path.startsWith('/login')) loggedOut();
        if (res.status === 403 && data?.code === 'csrf' && method !== 'GET' && !again && await freshToken()) {
            return api(path, { method, body, again: true, quiet });
        }
        if (res.ok) $('[data-logged-out]')?.remove();
        if (!res.ok) throw new ApiError(res.status, (data && typeof data === 'object' && data.error) || 'Fehler ' + res.status + '.', data);
        return data;
    }

    // ------------------------------------------------------------------ unsaved changes

    // the forms of a page that note their unsaved changes (dialogs have pk95-ui's own)
    const formKinds = ['data-status-page-form', 'data-password-form', 'data-passkey-add', 'data-passkey-confirm'];
    const formKey = (form) => {
        const kind = formKinds.find((k) => form.hasAttribute(k));
        return kind ? '[' + kind + ']' : null;
    };
    for (const name of ['input', 'change']) {
        document.addEventListener(name, (e) => {
            const form = e.target.closest?.('[data-page] form');
            if (form && formKey(form)) form.dataset.dirty = '1';
        });
    }
    const unsaved = () => !!document.querySelector('[data-page] form[data-dirty], dialog[open][data-dirty]');
    window.addEventListener('beforeunload', (e) => {
        if (document.querySelector('[data-page] form[data-dirty]')) e.preventDefault();
    });

    // loggedOut: the session is gone (a restart, idle too long). With unsaved input the page stays
    // and says so, the login opens beside it; otherwise straight to the login.
    function loggedOut() {
        const back = '/login?next=' + encodeURIComponent(location.pathname + location.search);
        if (!unsaved()) {
            location.href = back;
            return;
        }
        if ($('[data-logged-out]')) return;
        const note = document.createElement('div');
        note.className = 'pk-note pk-note--red';
        note.setAttribute('role', 'alert');
        note.dataset.loggedOut = '';
        note.innerHTML = '<div><b>Du bist abgemeldet</b>Kopiere deine Eingaben und melde dich neu an.</div>' +
            '<a class="pk-btn pk-btn--plain pk-btn--small" target="_blank" rel="noopener">Neu anmelden</a>';
        note.querySelector('a').href = back;
        ($('dialog[open] .pk-dialog__body') || $('[data-page]'))?.prepend(note);
    }

    // freshToken: the CSRF token of the current session (after signing in again in another tab);
    // true when it changed.
    async function freshToken() {
        try {
            const res = await fetch('/api/auth/state', { credentials: 'same-origin', headers: { Accept: 'application/json' } });
            const state = await res.json();
            const meta = $('meta[name="csrf-token"]');
            if (!state.csrfToken || !meta || state.csrfToken === meta.content) return false;
            meta.content = state.csrfToken;
            return true;
        } catch {
            return false;
        }
    }

    // busy: the button turns busy while fn runs (site/bausteine/knoepfe.html → Beschäftigt).
    async function busy(button, fn) {
        if (button?.disabled) return undefined;
        button?.setAttribute('aria-busy', 'true');
        if (button) button.disabled = true;
        try {
            return await fn();
        } finally {
            button?.removeAttribute('aria-busy');
            if (button) button.disabled = false;
        }
    }

    // ------------------------------------------------------------------ field errors

    const sprite = () => ($('svg.pk-icon use')?.getAttribute('href') || '/ui/icons.svg').split('#')[0];
    let errorIDs = 0;

    function clearErrors(form) {
        $$('[data-error]', form).forEach((slot) => { slot.hidden = true; slot.textContent = ''; });
        $$('[aria-invalid="true"]', form).forEach((c) => c.removeAttribute('aria-invalid'));
        const general = $('[data-general]', form);
        if (general) general.hidden = true;
    }

    // fieldError: the message under the field (site/bausteine/formulare.html); false without a slot.
    // "channelIds.0" finds the slot "channelIds".
    function fieldError(form, key, msg) {
        let slot = form.querySelector('[data-error="' + CSS.escape(key) + '"]');
        if (!slot) slot = form.querySelector('[data-error="' + CSS.escape(key.replace(/\.\d+$/, '')) + '"]');
        if (!slot) return false;
        slot.id ||= 'up-error-' + ++errorIDs;
        slot.innerHTML = '<svg class="pk-icon" aria-hidden="true"><use href="' + sprite() + '#warn"/></svg>';
        slot.append(' ' + msg);
        slot.hidden = false;
        const control = slot.closest('.pk-field, li')?.querySelector('input:not([type="hidden"]):not([disabled]), select, textarea') ||
            form.querySelector('[name="' + CSS.escape(key) + '"]:not([disabled])');
        if (control) {
            control.setAttribute('aria-invalid', 'true');
            control.setAttribute('aria-describedby', slot.id);
        }
        return true;
    }

    // fail: the fields of a refused save at their fields, the rest in the form's notice or a toast
    function fail(e, form) {
        if (e?.status === 401 && $('[data-logged-out]')) return; // the notice says it already
        const fields = e?.data && typeof e.data === 'object' ? e.data.fields : null;
        let shown = false;
        if (form && fields) for (const [k, v] of Object.entries(fields)) shown = fieldError(form, k, v) || shown;
        if (shown) return;
        const general = form && $('[data-general]', form);
        if (general) {
            general.firstElementChild.textContent = e?.message || 'PK95 Uptime antwortet nicht.';
            general.hidden = false;
            return;
        }
        toast('error', e?.message || 'PK95 Uptime antwortet nicht.');
    }

    document.addEventListener('input', (e) => {
        const control = e.target;
        if (!(control instanceof Element) || control.getAttribute('aria-invalid') !== 'true') return;
        const slot = document.getElementById(control.getAttribute('aria-describedby') || '');
        if (slot?.matches('[data-error]')) { slot.hidden = true; control.removeAttribute('aria-invalid'); }
    });

    // ------------------------------------------------------------------ swap and live refresh

    let loading = null;

    // swap: loads url and replaces [data-page]; the focused field keeps its focus and caret, sorted
    // tables keep their order, open details stay open.
    async function swap(url) {
        const target = url || location.pathname + location.search;
        loading?.abort();
        const ctl = new AbortController();
        loading = ctl;
        let res;
        try {
            res = await fetch(target, { credentials: 'same-origin', headers: { Accept: 'text/html' }, signal: ctl.signal });
        } catch (e) {
            if (e.name !== 'AbortError') ui().checkConnection();
            return;
        } finally {
            if (loading === ctl) loading = null;
        }
        if (res.redirected && new URL(res.url).pathname === '/login') {
            loggedOut();
            return;
        }
        if (res.status >= 500) ui().checkConnection();
        if (!res.ok) return;
        const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
        const next = doc.querySelector('[data-page]');
        const now = document.querySelector('[data-page]');
        if (!next || !now) return;
        const sorted = $$('table[id] th[aria-sort]', now).map((th) => [th.closest('table').id, th.cellIndex, th.getAttribute('aria-sort')]);
        const open = $$('details[id][open], [data-history] details[open]', now).length > 0;
        const active = document.activeElement;
        const id = active && now.contains(active) ? active.id : '';
        const sel = id && 'selectionStart' in active ? [active.selectionStart, active.selectionEnd] : null;
        // what was typed meanwhile wins over the value the server rendered (the search while it loads)
        const typed = id && active.matches('input:not([type="checkbox"]):not([type="radio"]), textarea') ? active.value : null;
        // unsaved forms move into the new page as they are (values, errors, listeners)
        const keep = $$('form[data-dirty]', now).map((f) => [formKey(f), f]).filter(([k]) => k);
        document.title = doc.title;
        now.replaceWith(document.adoptNode(next));
        for (const [key, form] of keep) $(key, next)?.replaceWith(form);
        for (const [table, index, dir] of sorted) {
            const el = document.getElementById(table);
            if (el && el.tHead?.rows[0]?.cells[index]?.getAttribute('aria-sort') !== dir) ui().sort(el, index, dir);
        }
        if (open) $$('[data-history] details', next).forEach((d) => { d.open = true; });
        if (id) {
            const el = document.getElementById(id);
            if (el) {
                if (typed !== null && 'value' in el) el.value = typed;
                el.focus();
                if (sel) try { el.setSelectionRange(...sel); } catch { /* not a text field */ }
            }
        }
        startPage();
    }

    // pageBusy: a dialog, unsaved input, a hidden tab or a focused field: the page is not replaced by
    // itself now.
    function pageBusy() {
        if (document.hidden || document.querySelector('dialog[open]') || unsaved()) return true;
        const a = document.activeElement;
        return !!(a && a.closest('[data-page]') && a.matches('input, select, textarea, .pk-combo *'));
    }

    // live: the server's event stream. A change refreshes the page a moment later; a busy page waits.
    let stale = false;
    let liveTimer = null;
    let source = null;
    function refreshSoon() {
        stale = true;
        clearTimeout(liveTimer);
        liveTimer = setTimeout(function tick() {
            if (!stale) return;
            if (pageBusy()) { liveTimer = setTimeout(tick, 2000); return; }
            stale = false;
            swap();
        }, 800);
    }
    // The browser keeps at most six connections per address. A page that was left or has been in the
    // background for a while closes its stream, so that other windows still load.
    let left = false;
    let retryTimer = null;
    let hiddenTimer = null;
    const hiddenGrace = 30_000;
    function live() {
        if (source || left || document.hidden || !$('[data-live]') || !window.EventSource) return;
        const own = new EventSource('/api/events');
        source = own;
        own.addEventListener('monitor', refreshSoon);
        own.addEventListener('deleted', refreshSoon);
        own.onerror = () => {
            if (source !== own) return; // closed by us meanwhile
            ui().checkConnection();
            if (own.readyState === EventSource.CLOSED) {
                source = null;
                clearTimeout(retryTimer);
                retryTimer = setTimeout(live, 5000); // live() opens nothing on a left or hidden page
            }
        };
    }
    function quiet() {
        clearTimeout(retryTimer);
        if (!source) return;
        const old = source;
        source = null;
        old.close();
    }
    window.addEventListener('pagehide', () => { left = true; clearTimeout(hiddenTimer); quiet(); });
    // A navigation asks for the next page before pagehide: with six windows that request would wait
    // for a connection this page holds. So the stream closes already here, and opens again if the
    // page stays after all (a cancelled navigation, the question about unsaved input).
    window.addEventListener('beforeunload', () => {
        quiet();
        setTimeout(() => { if (!left) live(); }, 3000);
    });
    window.addEventListener('pageshow', (e) => {
        if (!e.persisted) return; // back from the cache of the browser: the page may be old
        left = false;
        live();
        refreshSoon();
    });
    // as a fallback the page refreshes itself every minute, also when the stream is quiet
    setInterval(() => { if ($('[data-live]') && !document.hidden) refreshSoon(); }, 60_000);
    document.addEventListener('visibilitychange', () => {
        clearTimeout(hiddenTimer);
        if (document.hidden) {
            hiddenTimer = setTimeout(quiet, hiddenGrace);
            return;
        }
        if (left) return;
        const wasClosed = !source;
        live();
        if (wasClosed || stale) refreshSoon();
    });
    document.addEventListener('pk-online', () => { if (!pageBusy()) swap(); });
    window.addEventListener('popstate', () => swap());

    // the period of the response time chart: ?zeitraum=, then swap (site/bausteine/navigation.html)
    document.addEventListener('pk-change', (e) => {
        const group = e.target.closest?.('[data-range]');
        if (!group) return;
        const u = new URL(location.href);
        u.searchParams.set(group.dataset.range, e.detail.value);
        history.pushState(null, '', u);
        swap(u.pathname + u.search);
    });

    // ------------------------------------------------------------------ sign in, sign out

    // next: back to where the visitor came from, never to another site
    const safeNext = (v) => (typeof v === 'string' && v.startsWith('/') && !v.startsWith('//') && !v.startsWith('/\\') ? v : '/');

    async function signIn(form, button) {
        clearErrors(form);
        const f = form.elements;
        const setup = form.matches('[data-setup-form]');
        const body = setup
            ? { setupToken: f.setupToken.value.trim(), username: f.username.value.trim(), password: f.password.value }
            : { username: f.username.value.trim(), password: f.password.value, remember: !!f.remember?.checked };
        await busy(button, async () => {
            try {
                await api(setup ? '/api/auth/setup' : '/api/auth/login', { method: 'POST', body });
                location.assign(safeNext(form.dataset.next));
            } catch (e) {
                fail(e, form);
                if (!setup) f.password.select();
            }
        });
    }

    async function logout() {
        try {
            await api('/api/auth/logout', { method: 'POST', quiet: true });
        } catch (e) {
            if (e.status !== 401) { toast('error', e.message); return; }
        }
        location.href = '/login';
    }

    // ------------------------------------------------------------------ Monitore

    const monitorDialog = () => document.getElementById('monitor-dialog');
    const monitorForm = () => $('[data-monitor-form]', monitorDialog());
    const monitor = { id: null };

    const defaults = {
        'config.type': 'http', intervalSeconds: '60', timeoutSeconds: '10', retries: '1', retryIntervalSeconds: '20',
        'config.method': 'GET', 'config.acceptedStatus': '200-299', 'config.followRedirects': true, 'config.certWarnDays': '14',
        'config.recordType': 'A', 'config.graceSeconds': '60', 'config.warnDays': '14',
    };

    function setField(form, name, value) {
        const el = form.elements[name];
        if (!el) return;
        if (el.type === 'checkbox') el.checked = !!value;
        else if (el.multiple) {
            for (const o of el.options) o.selected = (value || []).includes(o.value);
            el.dispatchEvent(new Event('pk-sync'));
        } else el.value = value === undefined || value === null ? '' : String(value);
    }

    // the fields of the kind only, the others hidden and disabled so they are not sent
    function showKind(form) {
        const kind = form.elements['config.type'].value;
        for (const el of $$('[data-for]', form)) {
            const on = el.dataset.for.split(' ').includes(kind);
            el.hidden = !on;
            $$('input, select, textarea', el).forEach((c) => {
                const box = c.closest('.pk-secret');
                c.disabled = !on || (box ? box.dataset.state !== 'edit' : false);
            });
        }
        const keywordHelp = $('[data-keyword-help]', form);
        if (keywordHelp) keywordHelp.textContent = form.elements['config.method']?.value === 'HEAD' ? 'Nur mit GET' : 'Optional: muss in der Antwort vorkommen';
        const port = form.elements['config.port'];
        if (port && kind === 'certificate' && port.value === '') port.value = '443';
    }

    function openMonitor(title, submit) {
        const form = monitorForm();
        clearErrors(form);
        $('[data-test-result]', form).hidden = true;
        document.getElementById('monitor-dialog-title').textContent = title;
        $('[data-monitor-save]', form).textContent = submit;
        showKind(form);
        const d = monitorDialog();
        delete d.dataset.dirty;
        d.showModal();
    }

    function newMonitor() {
        const form = monitorForm();
        form.reset();
        monitor.id = null;
        form.elements['config.type'].disabled = false;
        for (const [k, v] of Object.entries(defaults)) setField(form, k, v);
        setField(form, 'channelIds', $$('option[data-default]', form).map((o) => o.value));
        $('[data-type-fixed]', form).hidden = true;
        openMonitor('Neuer Monitor', 'Anlegen');
    }

    async function editMonitor(id) {
        let m;
        try { m = await api('/api/monitors/' + encodeURIComponent(id)); } catch (e) { fail(e); return; }
        const form = monitorForm();
        form.reset();
        monitor.id = id;
        form.elements['config.type'].disabled = false;
        for (const [k, v] of Object.entries(defaults)) setField(form, k, v);
        setField(form, 'name', m.name);
        setField(form, 'group', m.group);
        for (const k of ['intervalSeconds', 'timeoutSeconds', 'retries', 'retryIntervalSeconds']) setField(form, k, m[k]);
        for (const [k, v] of Object.entries(m.config || {})) setField(form, 'config.' + k, v);
        setField(form, 'channelIds', m.channelIds || []);
        $('[data-type-fixed]', form).hidden = false;
        openMonitor('Monitor „' + m.name + '“ bearbeiten', 'Speichern');
        form.elements['config.type'].disabled = true;
    }

    // configBody: what the kind needs; empty optional fields are left out (the API counts "" as not set)
    function configBody(form) {
        const f = form.elements;
        const type = f['config.type'].value;
        const text = (n) => f['config.' + n].value.trim();
        switch (type) {
            case 'http': {
                const c = { type, url: text('url'), method: f['config.method'].value, acceptedStatus: text('acceptedStatus'),
                    followRedirects: f['config.followRedirects'].checked, ignoreTlsErrors: f['config.ignoreTlsErrors'].checked,
                    certWarnDays: int(text('certWarnDays')) };
                if (text('keyword')) { c.keyword = text('keyword'); c.keywordInverted = f['config.keywordInverted'].checked; }
                return c;
            }
            case 'tcp': return { type, host: text('host'), port: int(text('port')) };
            case 'ping': return { type, host: text('host') };
            case 'dns': {
                const c = { type, host: text('host'), recordType: f['config.recordType'].value };
                if (text('expected')) c.expected = text('expected');
                if (text('resolver')) c.resolver = text('resolver');
                return c;
            }
            case 'push': return { type, graceSeconds: int(text('graceSeconds')) };
            case 'certificate': return { type, host: text('host'), port: int(text('port')), warnDays: int(text('warnDays')) };
        }
        return { type };
    }

    function monitorBody(form) {
        const f = form.elements;
        const push = f['config.type'].value === 'push';
        return {
            name: f.name.value.trim(),
            group: f.group.value.trim(),
            intervalSeconds: int(f.intervalSeconds.value),
            timeoutSeconds: push ? 10 : int(f.timeoutSeconds.value),
            retries: push ? 0 : int(f.retries.value),
            retryIntervalSeconds: push ? 20 : int(f.retryIntervalSeconds.value),
            config: configBody(form),
            channelIds: f.channelIds ? [...f.channelIds.selectedOptions].map((o) => o.value) : [],
        };
    }

    async function saveMonitor(form, button) {
        clearErrors(form);
        const body = monitorBody(form);
        await busy(button, async () => {
            try {
                if (monitor.id) {
                    await api('/api/monitors/' + encodeURIComponent(monitor.id), { method: 'PUT', body });
                    toast('success', 'Monitor „' + body.name + '“ gespeichert.');
                } else {
                    const m = await api('/api/monitors', { method: 'POST', body });
                    toast('success', 'Monitor „' + body.name + '“ angelegt.');
                    if (m?.type === 'push') {
                        delete monitorDialog().dataset.dirty;
                        monitorDialog().close();
                        location.assign('/monitors/' + encodeURIComponent(m.id));
                        return;
                    }
                }
                delete monitorDialog().dataset.dirty;
                monitorDialog().close();
                swap();
            } catch (e) { fail(e, form); }
        });
    }

    const outcomeTitle = { up: 'Erfolgreich', warn: 'Erreichbar, mit Warnung', down: 'Fehlgeschlagen' };

    function testOutcome(out, tone, title, text) {
        out.className = 'pk-note' + (tone ? ' pk-note--' + tone : '');
        const b = document.createElement('b');
        b.textContent = title;
        out.firstElementChild.replaceChildren(b, text);
        out.hidden = false;
    }

    async function testMonitor(form, button) {
        clearErrors(form);
        const out = $('[data-test-result]', form);
        out.hidden = true;
        if (form.elements['config.type'].value === 'push') return;
        const f = form.elements;
        await busy(button, async () => {
            try {
                const r = await api('/api/monitors/test', { method: 'POST', body: { timeoutSeconds: int(f.timeoutSeconds.value), config: configBody(form) } });
                const tone = r.status === 'up' ? 'green' : r.status === 'warn' ? 'yellow' : 'red';
                testOutcome(out, tone, outcomeTitle[r.status] || r.status, (r.latencyMs !== null && r.latencyMs !== undefined ? r.latencyMs + ' ms · ' : '') + (r.message || ''));
                out.dataset.testResult = r.status;
            } catch (e) {
                if (e?.data?.fields) { fail(e, form); return; }
                testOutcome(out, 'red', 'Test nicht möglich', e.message);
            }
        });
    }

    async function monitorAction(button, attr, path, done) {
        await busy(button, async () => {
            try {
                await api('/api/monitors/' + encodeURIComponent(button.getAttribute(attr)) + '/' + path, { method: 'POST' });
                toast('success', done.replace('%s', button.dataset.name));
                swap();
            } catch (e) { fail(e); }
        });
    }

    async function deleteMonitor(button) {
        const name = button.dataset.name;
        const yes = await ui().confirm({ title: 'Monitor „' + name + '“ löschen?', text: 'Verlauf und Vorfälle des Monitors gehen verloren. Das lässt sich nicht rückgängig machen.', button: 'Löschen' });
        if (!yes) return;
        try {
            await api('/api/monitors/' + encodeURIComponent(button.dataset.monitorDelete), { method: 'DELETE' });
            toast('success', 'Monitor „' + name + '“ gelöscht.');
            if (button.dataset.after) location.assign(button.dataset.after); else swap();
        } catch (e) { fail(e); }
    }

    // search and status filter: in the address, then swap
    let searchTimer = null;
    function filterList(changes, push) {
        const u = new URL(location.href);
        for (const [k, v] of Object.entries(changes)) { if (v) u.searchParams.set(k, v); else u.searchParams.delete(k); }
        if (push) history.pushState(null, '', u); else history.replaceState(null, '', u);
        swap(u.pathname + u.search);
    }
    document.addEventListener('input', (e) => {
        if (!e.target.matches?.('[data-monitor-search]')) return;
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => filterList({ suche: e.target.value.trim() }), 300);
    });
    document.addEventListener('change', (e) => {
        if (e.target.matches?.('[data-status-filter]')) filterList({ status: e.target.value }, true);
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && e.target.matches?.('[data-monitor-search]') && e.target.value !== '') {
            e.target.value = '';
            filterList({ suche: '' });
        }
    });

    // ------------------------------------------------------------------ Gruppe umbenennen

    const group = { from: '' };
    const sameName = (a, b) => a.trim().normalize('NFC').toLocaleLowerCase('de') === b.trim().normalize('NFC').toLocaleLowerCase('de');

    function groupText(form) {
        const to = form.elements.to.value.trim();
        const names = JSON.parse(form.dataset.groups || '[]') || [];
        const into = to && !sameName(to, group.from) ? names.find((n) => sameName(n, to)) : null;
        $('[data-group-help]', form).textContent = to === '' ? 'Die Monitore haben dann keine Gruppe mehr.'
            : into ? 'Die Monitore kommen zur vorhandenen Gruppe „' + into + '“.' : 'Gilt für alle Monitore der Gruppe.';
        $('[data-group-save]', form).textContent = to === '' ? 'Gruppe auflösen' : into ? 'Zusammenführen' : 'Umbenennen';
        return into;
    }

    function renameGroup(name) {
        const d = document.getElementById('group-dialog');
        const form = $('[data-group-form]', d);
        form.reset();
        clearErrors(form);
        group.from = name;
        form.elements.to.value = name;
        groupText(form);
        document.getElementById('group-dialog-title').textContent = 'Gruppe „' + name + '“ umbenennen';
        delete d.dataset.dirty;
        d.showModal();
        form.elements.to.select();
    }

    async function saveGroup(form, button) {
        clearErrors(form);
        const into = groupText(form);
        await busy(button, async () => {
            try {
                const r = await api('/api/monitors/groups/rename', { method: 'POST', body: { from: group.from, to: form.elements.to.value.trim() } });
                toast('success', r.group === '' ? 'Gruppe aufgelöst.' : into ? 'Gruppen zusammengeführt.' : 'Gruppe umbenannt.');
                const d = document.getElementById('group-dialog');
                delete d.dataset.dirty;
                d.close();
                swap();
            } catch (e) { fail(e, form); }
        });
    }

    // ------------------------------------------------------------------ Statusseiten

    async function copyLink(button) {
        const url = location.origin + button.dataset.copyLink;
        try {
            await navigator.clipboard.writeText(url);
            toast('success', 'Link kopiert.');
        } catch {
            toast('error', 'Der Link ließ sich nicht kopieren: ' + url);
        }
    }

    async function deleteStatusPage(button) {
        const name = button.dataset.name;
        const yes = await ui().confirm({ title: 'Statusseite „' + name + '“ löschen?', text: 'Die öffentliche Adresse ist danach nicht mehr erreichbar. Die Monitore und ihr Verlauf bleiben.', button: 'Löschen' });
        if (!yes) return;
        try {
            await api('/api/status-pages/' + encodeURIComponent(button.dataset.statusPageDelete), { method: 'DELETE' });
            toast('success', 'Statusseite „' + name + '“ gelöscht.');
            const form = $('[data-status-page-form]');
            if (form) delete form.dataset.dirty;
            if (button.dataset.after) location.assign(button.dataset.after); else swap();
        } catch (e) { fail(e); }
    }

    const rangeHints = { '24h': 'Ein Balken pro Stunde.', '7d': 'Ein Balken pro sechs Stunden.', '30d': 'Ein Balken pro Tag.', '90d': 'Ein Balken pro Tag.' };

    function renumber(form) {
        const items = $$('[data-entries] > li', form);
        items.forEach((li, i) => {
            $('[data-pos]', li).textContent = (i + 1) + '.';
            const err = $('.pk-error', li);
            if (err) err.dataset.error = 'monitors.' + i + '.publicName';
        });
        $('[data-entries-empty]', form).hidden = items.length > 0;
        const picker = $('[data-entry-picker]', form);
        if (picker) picker.hidden = $('[data-entry-pick]', form).options.length === 0;
        const hint = $('[data-range-help]', form);
        if (hint) hint.textContent = (rangeHints[form.elements.range.value] || '') + ' Darunter steht die Verfügbarkeit über den ganzen Zeitraum.';
    }

    function addEntry(form) {
        const pick = $('[data-entry-pick]', form);
        const option = pick?.selectedOptions[0];
        if (!option) return;
        const li = $('[data-entry-template]', form).content.firstElementChild.cloneNode(true);
        li.dataset.entry = option.value;
        $('[data-entry-name]', li).textContent = option.textContent;
        $('[data-entry-type]', li).textContent = option.dataset.type || '';
        $('[data-entry-target]', li).textContent = option.dataset.target || '';
        $('[name="publicName"]', li).value = option.textContent;
        for (const b of $$('button[aria-label]', li)) b.setAttribute('aria-label', option.textContent + ' ' + b.getAttribute('aria-label').toLowerCase());
        $('[data-entries]', form).append(li);
        option.remove();
        pick.dispatchEvent(new Event('pk-sync'));
        form.dataset.dirty = '1';
        renumber(form);
        $('[name="publicName"]', li).select();
    }

    function moveEntry(button, up) {
        const li = button.closest('li');
        const form = li.closest('form');
        if (up && li.previousElementSibling) li.previousElementSibling.before(li);
        if (!up && li.nextElementSibling) li.nextElementSibling.after(li);
        form.dataset.dirty = '1';
        renumber(form);
        button.focus();
    }

    function removeEntry(button) {
        const li = button.closest('li');
        const form = li.closest('form');
        const pick = $('[data-entry-pick]', form);
        if (pick) {
            const option = document.createElement('option');
            option.value = li.dataset.entry;
            option.textContent = $('b', li).textContent;
            option.dataset.type = $('small > span', li)?.textContent || $('small', li)?.firstChild?.textContent?.replace(/ · $/, '') || '';
            option.dataset.target = $('small .pk-mono', li)?.textContent || '';
            pick.append(option);
            pick.dispatchEvent(new Event('pk-sync'));
        }
        li.remove();
        form.dataset.dirty = '1';
        renumber(form);
    }

    async function saveStatusPage(form, button) {
        clearErrors(form);
        const f = form.elements;
        const body = {
            slug: f.slug.value.trim().toLowerCase(), enabled: f.enabled.checked, title: f.title.value.trim(),
            description: f.description.value.trim(), range: f.range.value,
            monitors: $$('[data-entries] > li', form).map((li) => ({ monitorId: li.dataset.entry, publicName: $('[name="publicName"]', li).value.trim(), group: $('[name="group"]', li).value.trim() })),
        };
        await busy(button, async () => {
            try {
                if (form.dataset.id) {
                    await api('/api/status-pages/' + encodeURIComponent(form.dataset.id), { method: 'PUT', body });
                    delete form.dataset.dirty;
                    toast('success', 'Statusseite gespeichert.');
                    swap();
                } else {
                    const page = await api('/api/status-pages', { method: 'POST', body });
                    delete form.dataset.dirty;
                    toast('success', 'Statusseite angelegt.');
                    location.assign('/status-pages/' + encodeURIComponent(page.id));
                }
            } catch (e) {
                fail(e, form);
                $('[aria-invalid="true"]', form)?.focus();
            }
        });
    }

    // ------------------------------------------------------------------ Benachrichtigungen

    const channelDialog = () => document.getElementById('channel-dialog');
    const channelForm = () => $('[data-channel-form]', channelDialog());
    const channel = { id: null, secrets: [] };
    const channelList = () => JSON.parse($('[data-channels]')?.textContent || '[]') || [];

    // the block "Gespeichertes Passwort": set (stored, field off) or edit (field on)
    function secretState(box, state) {
        box.dataset.state = state;
        const input = $('.pk-secret__edit input', box);
        input.disabled = state !== 'edit' || !!box.closest('[hidden]');
        if (state !== 'edit') input.value = '';
    }

    function showChannelKind(form) {
        for (const field of $$('[data-secret]', form)) {
            const box = $('[data-secret-box]', field);
            const stored = channel.secrets.includes(field.dataset.secret);
            $('[data-secret-keep]', box).hidden = !stored;
            box.dataset.state = stored ? 'set' : 'edit';
        }
        showKind(form);
        $('[data-chat-list]', form).hidden = true;
    }

    function openChannel(title, submit) {
        const form = channelForm();
        clearErrors(form);
        document.getElementById('channel-dialog-title').textContent = title;
        $('[data-channel-save]', form).textContent = submit;
        showChannelKind(form);
        const d = channelDialog();
        delete d.dataset.dirty;
        d.showModal();
    }

    function newChannel() {
        const form = channelForm();
        form.reset();
        channel.id = null;
        channel.secrets = [];
        form.elements['config.type'].disabled = false;
        setField(form, 'config.type', 'telegram');
        setField(form, 'config.port', '587');
        setField(form, 'config.secure', 'false');
        setField(form, 'enabled', true);
        $('[data-type-fixed]', form).hidden = true;
        openChannel('Neuer Kanal', 'Anlegen');
    }

    function editChannel(id) {
        const c = channelList().find((x) => x.id === id);
        if (!c) { swap(); return; }
        const form = channelForm();
        form.reset();
        channel.id = id;
        channel.secrets = c.secretsSet || [];
        form.elements['config.type'].disabled = false;
        setField(form, 'name', c.name);
        setField(form, 'enabled', c.enabled);
        setField(form, 'defaultForNewMonitors', c.defaultForNewMonitors);
        for (const [k, v] of Object.entries(c.config || {})) setField(form, 'config.' + k, v);
        $('[data-type-fixed]', form).hidden = false;
        openChannel('Kanal „' + c.name + '“ bearbeiten', 'Speichern');
        form.elements['config.type'].disabled = true;
    }

    function channelBody(form) {
        const f = form.elements;
        const type = f['config.type'].value;
        const text = (n) => (f['config.' + n] && !f['config.' + n].disabled ? f['config.' + n].value.trim() : '');
        const config = { type };
        switch (type) {
            case 'telegram':
                config.chatId = text('chatId');
                if (text('botToken')) config.botToken = text('botToken');
                break;
            case 'discord':
            case 'slack':
                if (text('webhookUrl')) config.webhookUrl = text('webhookUrl');
                break;
            case 'email':
                Object.assign(config, { host: text('host'), port: int(text('port')), secure: f['config.secure'].value === 'true', from: text('from'), to: text('to') });
                if (text('username')) config.username = text('username');
                if (f['config.password'] && !f['config.password'].disabled && f['config.password'].value) config.password = f['config.password'].value;
                break;
        }
        return { name: f.name.value.trim(), enabled: f.enabled.checked, defaultForNewMonitors: f.defaultForNewMonitors.checked, config };
    }

    async function saveChannel(form, button) {
        clearErrors(form);
        const body = channelBody(form);
        await busy(button, async () => {
            try {
                if (channel.id) {
                    await api('/api/channels/' + encodeURIComponent(channel.id), { method: 'PUT', body });
                    toast('success', 'Kanal „' + body.name + '“ gespeichert.');
                } else {
                    await api('/api/channels', { method: 'POST', body });
                    toast('success', 'Kanal „' + body.name + '“ angelegt.');
                }
                delete channelDialog().dataset.dirty;
                channelDialog().close();
                swap();
            } catch (e) { fail(e, form); }
        });
    }

    const chatKinds = { private: 'Privat', group: 'Gruppe', channel: 'Kanal' };

    async function findChats(form, button) {
        clearErrors(form);
        const list = $('[data-chat-list]', form);
        list.hidden = true;
        const token = form.elements['config.botToken'];
        const body = {};
        if (token && !token.disabled && token.value.trim()) body.botToken = token.value.trim();
        if (channel.id) body.channelId = channel.id;
        const help = (text) => { const p = document.createElement('p'); p.className = 'pk-help'; p.textContent = text; return p; };
        const choose = (chat) => {
            setField(form, 'config.chatId', chat.id);
            form.elements['config.chatId'].dispatchEvent(new Event('input', { bubbles: true }));
        };
        await busy(button, async () => {
            let chats;
            try { chats = await api('/api/channels/telegram/chats', { method: 'POST', body }); } catch (e) { fail(e, form); return; }
            list.replaceChildren();
            if (!chats.length) {
                list.append(help('Noch kein Chat gefunden. Schreibe dem Bot eine Nachricht oder füge ihn zur Gruppe hinzu und versuche es dann noch einmal.'));
            } else if (chats.length === 1) {
                choose(chats[0]);
                list.append(help('Gefunden: ' + chats[0].name + ' (' + (chatKinds[chats[0].kind] || chats[0].kind) + ').'));
            } else {
                list.append(help('Welcher Chat soll die Alarme bekommen?'));
                const row = document.createElement('div');
                row.className = 'pk-actions';
                for (const chat of chats) {
                    const b = document.createElement('button');
                    b.type = 'button';
                    b.className = 'pk-btn pk-btn--plain pk-btn--small';
                    b.textContent = chat.name + ' (' + (chatKinds[chat.kind] || chat.kind) + ')';
                    b.addEventListener('click', () => { choose(chat); list.hidden = true; });
                    row.append(b);
                }
                list.append(row);
            }
            list.hidden = false;
        });
    }

    async function toggleChannel(sw) {
        const on = sw.getAttribute('aria-checked') !== 'true';
        const c = channelList().find((x) => x.id === sw.dataset.channelToggle);
        if (!c) return;
        sw.disabled = true;
        try {
            await api('/api/channels/' + encodeURIComponent(c.id), { method: 'PUT', body: { name: c.name, enabled: on, defaultForNewMonitors: c.defaultForNewMonitors, config: { ...c.config } } });
            sw.setAttribute('aria-checked', String(on));
            toast('success', 'Kanal „' + c.name + '“ ' + (on ? 'eingeschaltet.' : 'ausgeschaltet.'));
            swap();
        } catch (e) { fail(e); } finally { sw.disabled = false; }
    }

    async function testChannel(button) {
        await busy(button, async () => {
            try {
                await api('/api/channels/' + encodeURIComponent(button.dataset.channelTest) + '/test', { method: 'POST' });
                toast('success', 'Testnachricht an „' + button.dataset.name + '“ gesendet.');
            } catch (e) { fail(e); }
            swap();
        });
    }

    async function deleteChannel(button) {
        const name = button.dataset.name;
        const yes = await ui().confirm({ title: 'Kanal „' + name + '“ löschen?', text: 'Monitore melden dann nicht mehr über diesen Kanal.', button: 'Löschen' });
        if (!yes) return;
        try {
            await api('/api/channels/' + encodeURIComponent(button.dataset.channelDelete), { method: 'DELETE' });
            toast('success', 'Kanal „' + name + '“ gelöscht.');
            swap();
        } catch (e) { fail(e); }
    }

    // ------------------------------------------------------------------ Einstellungen

    async function changePassword(form, button) {
        clearErrors(form);
        const f = form.elements;
        if (f.newPassword.value !== f.repeat.value) {
            fieldError(form, 'repeat', 'Die beiden Passwörter sind nicht gleich.');
            return;
        }
        await busy(button, async () => {
            try {
                await api('/api/auth/password', { method: 'POST', body: { currentPassword: f.currentPassword.value, newPassword: f.newPassword.value } });
                form.reset();
                delete form.dataset.dirty;
                toast('success', 'Passwort geändert. Alle anderen Sitzungen sind beendet.');
            } catch (e) { fail(e, form); }
        });
    }

    // ------------------------------------------------------------------ passkeys

    const b64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')), (c) => c.charCodeAt(0)).buffer;
    const enc = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
    const webauthn = () => window.isSecureContext && typeof window.PublicKeyCredential === 'function';
    const aborted = (e) => ['NotAllowedError', 'AbortError'].includes(e?.name);

    async function createCredential(o) {
        const c = await navigator.credentials.create({ publicKey: { ...o, challenge: b64(o.challenge), user: { ...o.user, id: b64(o.user.id) },
            excludeCredentials: (o.excludeCredentials || []).map((x) => ({ ...x, id: b64(x.id) })) } });
        return { id: c.id, rawId: enc(c.rawId), type: c.type, authenticatorAttachment: c.authenticatorAttachment || undefined,
            clientExtensionResults: c.getClientExtensionResults(),
            response: { attestationObject: enc(c.response.attestationObject), clientDataJSON: enc(c.response.clientDataJSON),
                transports: c.response.getTransports ? c.response.getTransports() : undefined } };
    }

    async function getCredential(o) {
        const allow = (o.allowCredentials || []).map((x) => ({ ...x, id: b64(x.id) }));
        const c = await navigator.credentials.get({ publicKey: { ...o, challenge: b64(o.challenge), allowCredentials: allow.length ? allow : undefined } });
        return { id: c.id, rawId: enc(c.rawId), type: c.type, authenticatorAttachment: c.authenticatorAttachment || undefined,
            clientExtensionResults: c.getClientExtensionResults(),
            response: { authenticatorData: enc(c.response.authenticatorData), clientDataJSON: enc(c.response.clientDataJSON),
                signature: enc(c.response.signature), userHandle: c.response.userHandle ? enc(c.response.userHandle) : undefined } };
    }

    function explain(e, fallback) {
        if (e?.name === 'InvalidStateError') return 'Auf diesem Gerät gibt es schon einen Passkey für dein Konto.';
        if (e instanceof ApiError) {
            if (e.status === 403 && e.message) return e.message;
            if (e.status === 401 || e.status === 403) return 'Die Sitzung ist abgelaufen. Bitte lade die Seite neu.';
            if (e.status === 429) return 'Zu viele Versuche. Bitte warte einen Moment.';
            if (e.status === 422) return e.message || fallback;
            if (e.status === 0) return e.message;
            return 'Die App hat nicht richtig geantwortet. Bitte versuche es noch einmal.';
        }
        return 'Das hat nicht geklappt. Bitte versuche es noch einmal.';
    }

    function showError(el, text) {
        el.textContent = text;
        el.hidden = !text;
    }

    // the login page: "Mit Passkey anmelden" only when the app offers passkeys
    async function passkeyLogin(box) {
        if (box.dataset.ready || !webauthn()) return;
        box.dataset.ready = '1';
        try { await api('/login/passkey/options', { quiet: true }); } catch { return; }
        box.hidden = false;
        const err = $('[data-passkey-error]', box);
        $('[data-passkey-signin]', box).addEventListener('click', (e) => busy(e.currentTarget, async () => {
            showError(err, '');
            try {
                const { options } = await api('/login/passkey/options', { quiet: true });
                const credential = await getCredential(options);
                await api('/login/passkey', { method: 'POST', body: { credential, remember: !!$('#remember_me')?.checked }, quiet: true });
                location.assign(safeNext(box.dataset.next));
            } catch (x) {
                if (!aborted(x)) showError(err, explain(x, 'Dieser Passkey gilt hier nicht (mehr). Melde dich mit deinem Passwort an und lege ihn neu an.'));
            }
        }));
    }

    const stamp = (s) => (s ? new Date(s * 1000).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

    // the passkeys page: list, add (after the password when the app asks for it), remove
    function passkeyPage(box) {
        if (box.dataset.ready) return;
        box.dataset.ready = '1';
        const list = $('[data-passkey-list]', box);
        const body = $('[data-passkeys-body]', box);
        const err = $('[data-passkey-error]', box);
        const add = $('[data-passkey-add]', box);
        const confirmForm = $('[data-passkey-confirm]', box);
        const hint = $('[data-passkey-hint]', box);
        let reason = !window.isSecureContext ? 'Passkeys brauchen eine Adresse mit HTTPS. Öffne die App über ihre Domain.'
            : !webauthn() ? 'Dieser Browser unterstützt keine Passkeys.' : '';
        let available = true;
        let pending = null;

        const render = (items) => {
            $('[data-passkeys-loading]', box).hidden = true;
            list.replaceChildren(...items.map((p) => {
                const li = document.createElement('li');
                li.dataset.passkey = p.id;
                li.innerHTML = '<svg class="pk-icon" aria-hidden="true"><use href="' + sprite() + '#key"/></svg><div><b></b><small></small></div>' +
                    '<button type="button" class="pk-iconbtn pk-iconbtn--red" data-pk-tip="Entfernen"><svg class="pk-icon" aria-hidden="true"><use href="' + sprite() + '#trash"/></svg></button>';
                li.querySelector('b').textContent = p.name;
                li.querySelector('small').textContent = [p.authenticator, p.created_at ? 'angelegt ' + stamp(p.created_at) : '',
                    p.last_used_at ? 'zuletzt benutzt ' + stamp(p.last_used_at) : 'noch nicht benutzt'].filter(Boolean).join(' · ');
                const button = li.querySelector('button');
                button.setAttribute('aria-label', 'Passkey ' + p.name + ' entfernen');
                button.addEventListener('click', () => remove(p, button));
                return li;
            }));
            list.hidden = items.length === 0;
            body.hidden = false;
            $('[data-passkey-empty]', box).hidden = items.length > 0 || !available || !!reason;
            hint.hidden = !reason;
            hint.firstElementChild.textContent = reason;
            add.hidden = !available || !!reason || !!pending;
        };
        const load = async () => {
            try {
                render(await api('/account/passkeys'));
            } catch (e) {
                if (e instanceof ApiError && e.status === 404) {
                    available = false;
                    reason = e.message || 'Passkeys sind hier nicht eingerichtet: Die App braucht dafür ihre Adresse mit HTTPS (PUBLIC_URL).';
                } else showError(err, explain(e, ''));
                render([]);
            }
        };
        const run = async (fn, button) => busy(button, async () => {
            showError(err, '');
            try {
                const text = await fn();
                await load();
                toast('success', text);
            } catch (e) {
                if (e instanceof ApiError && e.status === 423) {
                    pending = fn;
                    add.hidden = true;
                    confirmForm.hidden = false;
                    confirmForm.elements.password.focus();
                } else if (!aborted(e)) showError(err, explain(e, 'Der Passkey ließ sich nicht anlegen. Bitte versuche es noch einmal.'));
            }
        });
        const remove = async (p, button) => {
            const yes = await ui().confirm({ title: 'Passkey „' + p.name + '“ entfernen?', button: 'Entfernen',
                text: 'Mit „' + p.name + '“ kannst du dich danach nicht mehr anmelden. Den Eintrag auf deinem Gerät löschst du dort selbst.' });
            if (yes) run(async () => { await api('/account/passkeys/' + encodeURIComponent(p.id), { method: 'DELETE' }); return 'Passkey entfernt.'; }, button);
        };
        add.addEventListener('submit', (e) => {
            e.preventDefault();
            const name = add.elements.name.value.trim();
            if (name === '') { showError(err, 'Bitte gib dem Passkey einen Namen.'); return; }
            run(async () => {
                const { options } = await api('/account/passkeys/options');
                const credential = await createCredential(options);
                await api('/account/passkeys', { method: 'POST', body: { name, credential } });
                add.reset();
                delete add.dataset.dirty;
                return 'Passkey hinzugefügt. Du kannst dich ab jetzt damit anmelden.';
            }, e.submitter);
        });
        const closeConfirm = () => {
            confirmForm.reset();
            delete confirmForm.dataset.dirty;
            confirmForm.hidden = true;
            pending = null;
            add.hidden = !available || !!reason;
        };
        confirmForm.addEventListener('submit', (e) => {
            e.preventDefault();
            busy(e.submitter, async () => {
                showError(err, '');
                try {
                    await api('/account/confirm', { method: 'POST', body: { password: confirmForm.elements.password.value } });
                } catch (x) { showError(err, explain(x, 'Das Passwort ist falsch.')); return; }
                const fn = pending;
                closeConfirm();
                await run(fn, null);
            });
        });
        $('[data-passkey-cancel]', box).addEventListener('click', () => { closeConfirm(); showError(err, ''); });
        load();
    }

    // ------------------------------------------------------------------ clicks and forms

    document.addEventListener('click', (e) => {
        const hit = (sel) => e.target.closest?.(sel);
        let el;
        if ((el = hit('[data-logout]'))) logout();
        else if ((el = hit('[data-monitor-new]'))) newMonitor();
        else if ((el = hit('[data-monitor-edit]'))) editMonitor(el.dataset.monitorEdit);
        else if ((el = hit('[data-monitor-check]'))) monitorAction(el, 'data-monitor-check', 'check-now', 'Prüfung von „%s“ ausgeführt.');
        else if ((el = hit('[data-monitor-pause]'))) monitorAction(el, 'data-monitor-pause', 'pause', 'Monitor „%s“ pausiert.');
        else if ((el = hit('[data-monitor-resume]'))) monitorAction(el, 'data-monitor-resume', 'resume', 'Monitor „%s“ läuft wieder.');
        else if ((el = hit('[data-monitor-delete]'))) deleteMonitor(el);
        else if ((el = hit('[data-monitor-test]'))) testMonitor(el.form, el);
        else if ((el = hit('[data-group-rename]'))) renameGroup(el.dataset.groupRename);
        else if ((el = hit('[data-copy-link]'))) copyLink(el);
        else if ((el = hit('[data-status-page-delete]'))) deleteStatusPage(el);
        else if ((el = hit('[data-entry-add]'))) addEntry(el.form);
        else if ((el = hit('[data-entry-up]'))) moveEntry(el, true);
        else if ((el = hit('[data-entry-down]'))) moveEntry(el, false);
        else if ((el = hit('[data-entry-remove]'))) removeEntry(el);
        else if ((el = hit('[data-channel-new]'))) newChannel();
        else if ((el = hit('[data-channel-edit]'))) editChannel(el.dataset.channelEdit);
        else if ((el = hit('[data-channel-test]'))) testChannel(el);
        else if ((el = hit('[data-channel-delete]'))) deleteChannel(el);
        else if ((el = hit('[data-channel-toggle]'))) toggleChannel(el);
        else if ((el = hit('[data-telegram-chats]'))) findChats(el.form, el);
        else if ((el = hit('[data-search-clear]'))) { e.preventDefault(); const s = $('[data-monitor-search]'); if (s) s.value = ''; filterList({ suche: '', status: '' }, true); }
    });

    document.addEventListener('change', (e) => {
        const form = e.target.form;
        if (!form) return;
        if (form.matches('[data-monitor-form]') && (e.target.name === 'config.type' || e.target.name === 'config.method')) showKind(form);
        if (form.matches('[data-channel-form]') && e.target.name === 'config.type') showChannelKind(form);
        if (form.matches('[data-channel-form]') && e.target.name === 'config.secure') {
            const port = form.elements['config.port'];
            if (port.value === '' || port.value === '587' || port.value === '465') port.value = e.target.value === 'true' ? '465' : '587';
        }
        if (form.matches('[data-status-page-form]') && e.target.name === 'range') renumber(form);
    });
    document.addEventListener('input', (e) => {
        if (e.target.form?.matches('[data-group-form]')) groupText(e.target.form);
    });

    document.addEventListener('submit', (e) => {
        const form = e.target;
        const run = (fn) => { e.preventDefault(); fn(form, e.submitter); };
        if (form.matches('[data-login-form], [data-setup-form]')) run(signIn);
        else if (form.matches('[data-monitor-form]')) run(saveMonitor);
        else if (form.matches('[data-group-form]')) run(saveGroup);
        else if (form.matches('[data-status-page-form]')) run(saveStatusPage);
        else if (form.matches('[data-channel-form]')) run(saveChannel);
        else if (form.matches('[data-password-form]')) run(changePassword);
    });

    // ------------------------------------------------------------------ start

    function startPage() {
        $$('[data-passkey-login]').forEach(passkeyLogin);
        $$('[data-passkeys]').forEach(passkeyPage);
        $$('[data-status-page-form]').forEach(renumber);
        live();
    }

    startPage();
})();
