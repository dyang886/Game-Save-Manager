const { app, dialog, net, safeStorage, shell } = require('electron');

const crypto = require('crypto');
const dns = require('dns');
const fs = require('fs');
const fsOriginal = require('original-fs');
const http = require('http');
const https = require('https');
const { isIPv4 } = require('net');
const path = require('path');
const tls = require('tls');

const i18next = require('i18next');

const { getMainWin, readSvg } = require('../global');

// Shared by the cloud connectors: browser sign-in, token storage, and the servers users give the address of
const APP_NAME = 'Game Save Manager';
const SIGN_IN_TIMEOUT = 5 * 60 * 1000;

let pendingSignIn = null;

// Electron's fetch uses the system proxy
const request = (url, options) => (net && net.fetch ? net.fetch(url, options) : fetch(url, options));
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const base64Url = (buffer) => buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function signInRequired() {
    const error = new Error(i18next.t('cloud.sign_in_expired'));
    error.signInRequired = true;
    return error;
}

// Encrypted by the system where available
function tokenStore(fileName) {
    const file = () => path.join(app.getPath('userData'), 'GSM Settings', fileName);
    return {
        load() {
            try {
                const stored = fsOriginal.readFileSync(file());
                return JSON.parse(safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(stored) : stored.toString());
            } catch {
                return null;
            }
        },
        save(tokens) {
            const text = JSON.stringify(tokens);
            fsOriginal.writeFileSync(file(), safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(text) : text);
        },
        clear: () => fsOriginal.promises.rm(file(), { force: true }),
    };
}

function pkce() {
    const verifier = base64Url(crypto.randomBytes(48));
    return {
        verifier,
        challenge: base64Url(crypto.createHash('sha256').update(verifier).digest()),
        state: base64Url(crypto.randomBytes(16)),
    };
}

// One browser trip at a time, ending on answer, cancel or timeout; port 0 picks a free one
function browserTrip(answer, open, port = 0) {
    if (pendingSignIn) pendingSignIn();

    return new Promise((resolve, reject) => {
        const ending = (settle) => (value) => {
            clearTimeout(timer);
            pendingSignIn = null;
            server.close();
            settle(value);
        };
        const server = http.createServer((req, res) => answer(new URL(req.url, 'http://localhost'), res, ending(resolve), ending(reject), req));
        const timer = setTimeout(() => ending(reject)(new Error(i18next.t('cloud.sign_in_timeout'))), SIGN_IN_TIMEOUT);
        pendingSignIn = () => ending(reject)(Object.assign(new Error(i18next.t('cloud.sign_in_cancelled')), { cancelled: true }));

        server.on('error', (error) => ending(reject)(error.code === 'EADDRINUSE' ? new Error(i18next.t('cloud.port_in_use', { port })) : error));
        server.listen(port, '127.0.0.1', () => open(server.address().port));
    });
}

// A sign-in approved without coming back to the app (a device code), cancelled like a browser trip
function signInWait(wait) {
    if (pendingSignIn) pendingSignIn();

    const controller = new AbortController();
    const cancel = () => controller.abort();
    pendingSignIn = cancel;
    return wait(controller.signal).catch((error) => {
        throw controller.signal.aborted ? Object.assign(new Error(i18next.t('cloud.sign_in_cancelled')), { cancelled: true }) : error;
    }).finally(() => {
        if (pendingSignIn === cancel) pendingSignIn = null;
    });
}

// ======================================================================
// Servers users give the address of (WebDAV, S3), reached with Node's http
// ======================================================================
const NETWORK_ERRORS = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ENOTFOUND']);

// Plain http only on the local network, or a private one such as Tailscale's 100.64.0.0/10 (which encrypts itself),
// so the sign-in never crosses the internet unencrypted
function isLocal(address) {
    if (isIPv4(address)) {
        const [a, b] = address.split('.').map(Number);
        return a === 10 || a === 127 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 169 && b === 254)
            || (a === 100 && b >= 64 && b < 128);
    }
    const lower = address.toLowerCase();
    if (lower.startsWith('::ffff:') && isIPv4(lower.slice(7))) return isLocal(lower.slice(7));
    return lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower);
}

// Checked on every connection, so a name later pointed elsewhere is refused too
function localLookup(hostname, options, callback) {
    dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
        if (!error && !addresses.every(({ address }) => isLocal(address))) error = new Error(i18next.t('cloud.http_local_only'));
        if (error) return callback(error);
        options.all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family);
    });
}

// Windows' certificates and Node's own
let authorities = null;
const trustedAuthorities = () => (authorities = authorities || [...new Set([...tls.getCACertificates('bundled'), ...tls.getCACertificates('system')])]);

async function askTrust(host, fingerprint, changed) {
    const { response } = await dialog.showMessageBox(getMainWin(), {
        type: 'warning',
        title: i18next.t('cloud.certificate_title'),
        message: i18next.t(changed ? 'cloud.certificate_changed_ask' : 'cloud.certificate_ask', { host, interpolation: { escapeValue: false } }),
        // Two lines of 16 bytes
        detail: `${i18next.t('cloud.certificate_detail')}\n\nSHA-256:\n${fingerprint.slice(0, 47)}\n${fingerprint.slice(48)}`,
        buttons: [i18next.t('cloud.trust'), i18next.t('cloud.cancel')],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
    });
    return response === 0;
}

// Over https nothing is sent before the certificate is trusted, by Windows or by the pin the user accepted (pinned())
function serverAgent(secure, host, pinned) {
    const agent = new (secure ? https : http).Agent({ keepAlive: true, maxSockets: 6 });
    if (secure) agent.createConnection = (options, done) => {
        const socket = tls.connect({ ...options, ca: trustedAuthorities(), rejectUnauthorized: false });
        socket.once('error', done);
        socket.once('secureConnect', () => {
            socket.removeListener('error', done);
            const { fingerprint256 } = socket.getPeerCertificate();
            const pin = pinned();
            if (socket.authorized || (pin && fingerprint256 === pin)) return done(null, socket);
            socket.destroy();
            done(Object.assign(new Error(i18next.t(pin ? 'cloud.certificate_changed' : 'cloud.certificate_untrusted', { host })), { certificate: fingerprint256 }));
        });
    };
    return agent;
}

// Folder paths as their parts; page ids are paths with a leading slash, as 'root' means the top
const segments = (path) => String(path || '').split(/[\\/]/).map(part => part.trim()).filter(Boolean);
const pathText = (parts) => `/${parts.join('/')}`;
const samePath = (a, b) => a.length === b.length && a.every((part, i) => part === b[i]);
const within = (parts, folder) => parts.length >= folder.length && folder.every((part, i) => part === parts[i]);

async function textOf(res) {
    let text = '';
    res.setEncoding('utf8');
    for await (const chunk of res) text += chunk;
    return text;
}

const HTML = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' };

let logo = '';
try {
    logo = fs.readFileSync(path.join(__dirname, '../assets/logo.svg')).toString('base64');
} catch { }


// The look shared by every page the app shows in the browser; page scripts update it through show()
const MARKS = { working: readSvg('circle-notch'), done: readSvg('circle-check'), stopped: readSvg('circle-exclamation') };

const asText = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function page({ state, title, detail = '', body = '', script = '' }) {
    return `<!DOCTYPE html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${APP_NAME}</title>
<style>
    :root { --page: #f3f4f6; --card: #fff; --line: #e5e7eb; --text: #111827; --quiet: #6b7280; --working: #1d4ed8; --done: #16a34a; --stopped: #d97706; }
    @media (prefers-color-scheme: dark) {
        :root { --page: #111827; --card: #1f2937; --line: #374151; --text: #f9fafb; --quiet: #9ca3af; --working: #3b82f6; --done: #22c55e; --stopped: #f59e0b; }
    }
    body { display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; background: var(--page); color: var(--text); font-family: system-ui, "Segoe UI", sans-serif; }
    main { box-sizing: border-box; width: min(32rem, 100vw - 2rem); padding: 2rem 2rem 2.25rem; border: 1px solid var(--line); border-radius: .75rem; background: var(--card); text-align: center; }
    header { display: flex; align-items: center; justify-content: center; gap: .6rem; margin-bottom: 1.75rem; color: var(--quiet); font-size: .95rem; font-weight: 600; }
    header img { width: 1.5rem; height: 1.5rem; }
    svg { display: none; width: 3.25rem; height: 3.25rem; margin: 0 auto 1.1rem; }
    main[data-state="working"] .working { display: block; color: var(--working); animation: turn .9s linear infinite; }
    main[data-state="done"] .done { display: block; color: var(--done); }
    main[data-state="stopped"] .stopped { display: block; color: var(--stopped); }
    h1 { margin: 0; font-size: 1.2rem; font-weight: 600; }
    p { min-height: 1.4em; margin: .6rem 0 0; color: var(--quiet); font-size: .95rem; }
    @keyframes turn { to { transform: rotate(360deg); } }
</style>
<main data-state="${state}">
    <header>${logo && `<img src="data:image/svg+xml;base64,${logo}" alt="">`}${APP_NAME}</header>
    ${Object.entries(MARKS).map(([name, drawing]) => drawing.replace('<svg ', `<svg class="${name}" aria-hidden="true" `)).join('')}
    <h1 id="title">${asText(title)}</h1>
    <p id="detail">${asText(detail)}</p>
    ${body}
</main>
${script && `<script>
const show = (state, title, detail) => {
    document.querySelector('main').dataset.state = state;
    document.getElementById('title').textContent = title;
    document.getElementById('detail').textContent = detail || '';
};
${script}
</script>`}`;
}

// Folder browser page; listings come from this machine, so the token never reaches the browser
function folderPage(secret, top, note) {
    const settings = {
        secret,
        top,
        note,
        title: i18next.t('cloud.picker_title'),
        choose: i18next.t('cloud.folder_choose_this'),
        cancel: i18next.t('cloud.cancel'),
        empty: i18next.t('cloud.no_folders_here'),
        failed: i18next.t('cloud.folders_failed'),
        inside: i18next.t('cloud.folder_inside_itself'),
        backups: i18next.t('cloud.folder_is_backups'),
        within: i18next.t('cloud.folder_inside_backups'),
        picked: i18next.t('cloud.folder_picked'),
        none: i18next.t('cloud.no_folder_chosen'),
        close: i18next.t('cloud.close_tab'),
        newFolder: i18next.t('cloud.new_folder'),
        folderName: i18next.t('cloud.folder_name'),
        create: i18next.t('cloud.create'),
        createFailed: i18next.t('cloud.folder_create_failed'),
    };
    const folderIcon = readSvg('folder') && `data:image/svg+xml,${encodeURIComponent(readSvg('folder'))}`;
    return page({
        state: 'working',
        title: settings.title,
        body: `<style>
    main:not([data-state="choosing"]) .choosing { display: none; }
    .choosing { margin-top: 1.5rem; text-align: left; }
    .choosing button { border: 0; background: none; color: inherit; font: inherit; cursor: pointer; }
    #trail { display: flex; flex-wrap: wrap; gap: .15rem .35rem; margin-bottom: .6rem; font-size: .95rem; }
    #trail button { padding: 0; color: var(--working); }
    #trail button:last-child { color: var(--text); font-weight: 600; cursor: default; }
    #trail button + button::before { content: "\\203A"; margin-right: .35rem; color: var(--quiet); font-weight: 400; }
    #folders { height: min(18rem, 45vh); overflow-y: auto; border: 1px solid var(--line); border-radius: .5rem; }
    #folders.loading { opacity: .5; pointer-events: none; }
    #folders > button { position: relative; display: block; width: 100%; padding: .6rem .75rem .6rem 2.6rem; border-bottom: 1px solid var(--line); text-align: left; overflow-wrap: anywhere; }
    #folders > button:hover { background: var(--page); }
    ${folderIcon && `#folders > button::before, #naming::before { content: ""; position: absolute; left: .8rem; top: 50%; width: 1.2rem; height: 1.2rem; transform: translateY(-50%);
        background: var(--working); -webkit-mask: url("${folderIcon}") center / contain no-repeat; mask: url("${folderIcon}") center / contain no-repeat; }`}
    #folders span { display: block; padding: 1rem; color: var(--quiet); text-align: center; }
    #naming { position: relative; display: flex; gap: .5rem; padding: .45rem .75rem .45rem 2.6rem; border-bottom: 1px solid var(--line); }
    #naming input { flex: 1; min-width: 0; padding: .3rem .5rem; border: 1px solid var(--line); border-radius: .375rem; background: var(--page); color: var(--text); font: inherit; }
    #naming input:focus { outline: 2px solid var(--working); outline-offset: -1px; }
    #naming button { padding: .3rem .8rem; border-radius: .375rem; background: var(--working); color: #fff; font-weight: 600; }
    #naming button:disabled { opacity: .5; cursor: default; }
    .choosing footer { display: flex; justify-content: flex-end; gap: .5rem; margin-top: 1rem; }
    .choosing footer button { padding: .55rem 1rem; border-radius: .5rem; font-weight: 600; }
    #new { margin-right: auto; color: var(--working); }
    #cancel { color: var(--quiet); }
    #new:hover, #cancel:hover { background: var(--page); }
    #new:disabled { opacity: .5; cursor: default; background: none; }
    #choose { background: var(--working); color: #fff; }
    #choose:disabled { opacity: .5; cursor: default; }
</style>
<section class="choosing">
    <nav id="trail"></nav>
    <div id="folders"></div>
    <footer><button type="button" id="new"></button><button type="button" id="cancel"></button><button type="button" id="choose"></button></footer>
</section>`,
        script: `const settings = ${JSON.stringify(settings).replace(/</g, '\\u003c')};
const list = document.getElementById('folders'), crumbs = document.getElementById('trail'), choose = document.getElementById('choose'), cancel = document.getElementById('cancel'), add = document.getElementById('new');
const button = (text, act) => Object.assign(document.createElement('button'), { type: 'button', textContent: text, onclick: act });
const note = (text) => Object.assign(document.createElement('span'), { textContent: text });
const address = (action, query) => '/' + settings.secret + '/' + action + '?' + new URLSearchParams(query);
const finish = (answer, state, title) => { fetch(address('done', answer)); show(state, title, settings.close); };
let trail = [], folders = null, naming = null;

function render(detail) {
    // Not into the current folder or another backups folder; another backups folder itself can be chosen
    const here = trail[trail.length - 1];
    const inside = trail.some(folder => folder.app);
    const within = trail.slice(0, -1).some(folder => folder.backups);
    crumbs.replaceChildren(...trail.map((folder, depth) => button(folder.name, () => depth < trail.length - 1 && open(trail.slice(0, depth + 1)))));
    const rows = folders ? folders.map(folder => button(folder.name, () => open([...trail, folder]))) : [note(settings.failed)];
    list.replaceChildren(...(naming ? [naming] : []), ...(rows.length || naming ? rows : [note(settings.empty)]));
    choose.disabled = !folders || inside || within;
    add.disabled = choose.disabled || Boolean(here.backups);
    show('choosing', settings.title, detail || (inside ? settings.inside : within ? settings.within : here.backups ? settings.backups : settings.note));
}

async function open(path) {
    list.classList.add('loading');
    const response = await fetch(address('folders', { id: path[path.length - 1].id })).catch(() => null);
    const answer = response && response.ok ? await response.json() : null;
    folders = answer && answer.folders;
    if (answer && answer.backups) path[path.length - 1].backups = true;
    trail = path;
    naming = null;
    render();
    list.classList.remove('loading');
    list.scrollTop = 0;
}

// A name field atop the list; the new folder opens once made
function startNaming() {
    const name = Object.assign(document.createElement('input'), { placeholder: settings.folderName, maxLength: 255, spellcheck: false, autocomplete: 'off' });
    const create = Object.assign(document.createElement('button'), { type: 'submit', textContent: settings.create, disabled: true });
    name.oninput = () => { create.disabled = !name.value.trim(); };
    name.onkeydown = (event) => { if (event.key === 'Escape') { naming = null; render(); } };
    naming = Object.assign(document.createElement('form'), { id: 'naming' });
    naming.onsubmit = async (event) => {
        event.preventDefault();
        create.disabled = name.readOnly = true;
        const response = await fetch(address('new', { id: trail[trail.length - 1].id, name: name.value.trim() }), { method: 'POST' }).catch(() => null);
        const answer = response ? await response.json().catch(() => ({})) : {};
        if (response && response.ok) return open([...trail, answer]);
        create.disabled = name.readOnly = false;
        show('choosing', settings.title, answer.error || settings.createFailed);
        name.focus();
    };
    naming.append(name, create);
    render();
    list.scrollTop = 0;
    name.focus();
}

add.textContent = settings.newFolder;
add.onclick = () => (naming ? naming.querySelector('input').focus() : startNaming());
cancel.textContent = settings.cancel;
cancel.onclick = () => finish({ error: 'none' }, 'stopped', settings.none);
choose.textContent = settings.choose;
choose.onclick = () => finish({ id: trail[trail.length - 1].id || 'root' }, 'done', settings.picked);
open([{ id: '', name: settings.top }]);`,
    });
}

// Lets the user choose a folder in the browser: resolves its id, or 'root' for the top.
// list(id) gives { folders: [{ id, name, app? }], backups? } for id ('' for the top): app marks the current
// backups folder, backups says id is itself a backups folder. make(id, name) gives { id, name }, or { error }
// for a refused name. note says what choosing a folder does.
function chooseFolderInBrowser({ top, note, list, make }) {
    const sendJson = (res, status, body) => res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
    // A secret path, so only the opened tab finds the page
    const secret = pkce().state;
    return browserTrip(async (url, res, resolve, reject, req) => {
        if (url.pathname === `/${secret}`) {
            res.writeHead(200, HTML).end(folderPage(secret, top, note));
        } else if (url.pathname === `/${secret}/folders`) {
            try {
                const found = await list(url.searchParams.get('id') || '');
                found.folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
                sendJson(res, 200, found);
            } catch {
                res.writeHead(502).end();
            }
        } else if (url.pathname === `/${secret}/new` && req.method === 'POST') {
            const name = (url.searchParams.get('name') || '').trim();
            if (!name || /[\\/]/.test(name) || /^\.+$/.test(name)) return sendJson(res, 400, { error: i18next.t('cloud.folder_name_invalid') });
            try {
                const made = await make(url.searchParams.get('id') || '', name);
                sendJson(res, made.error ? 400 : 200, made);
            } catch {
                sendJson(res, 502, { error: i18next.t('cloud.folder_create_failed') });
            }
        } else if (url.pathname === `/${secret}/done`) {
            res.writeHead(204, { Connection: 'close' }).end();
            const id = url.searchParams.get('id');
            id ? resolve(id) : reject(Object.assign(new Error(i18next.t('cloud.no_folder_chosen')), { cancelled: true }));
        } else {
            res.writeHead(404).end();
        }
    }, port => shell.openExternal(`http://localhost:${port}/${secret}`));
}

module.exports = {
    APP_NAME,
    request,
    sleep,
    signInRequired,
    tokenStore,
    pkce,
    browserTrip,
    signInWait,
    chooseFolderInBrowser,
    cancelBrowserTrip: () => {
        if (pendingSignIn) pendingSignIn();
    },
    HTML,
    page,
    NETWORK_ERRORS,
    isLocal,
    localLookup,
    askTrust,
    serverAgent,
    textOf,
    segments,
    pathText,
    samePath,
    within,
};
