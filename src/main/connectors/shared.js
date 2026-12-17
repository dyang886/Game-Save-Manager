const { app, net, safeStorage } = require('electron');

const crypto = require('crypto');
const fs = require('fs');
const fsOriginal = require('original-fs');
const http = require('http');
const path = require('path');

const i18next = require('i18next');

const { readSvg } = require('../global');

// Shared by the cloud connectors: browser sign-in and token storage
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

// One browser trip at a time, ending on answer, cancel or timeout
function browserTrip(answer, open) {
    if (pendingSignIn) pendingSignIn();

    return new Promise((resolve, reject) => {
        const ending = (settle) => (value) => {
            clearTimeout(timer);
            pendingSignIn = null;
            server.close();
            settle(value);
        };
        const server = http.createServer((req, res) => answer(new URL(req.url, 'http://localhost'), res, ending(resolve), ending(reject)));
        const timer = setTimeout(() => ending(reject)(new Error(i18next.t('cloud.sign_in_timeout'))), SIGN_IN_TIMEOUT);
        pendingSignIn = () => ending(reject)(new Error(i18next.t('cloud.sign_in_cancelled')));

        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => open(server.address().port));
    });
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

module.exports = {
    APP_NAME,
    request,
    sleep,
    signInRequired,
    tokenStore,
    pkce,
    browserTrip,
    cancelBrowserTrip: () => {
        if (pendingSignIn) pendingSignIn();
    },
    HTML,
    page,
};
