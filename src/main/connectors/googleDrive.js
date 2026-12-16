const { app, net, safeStorage, shell } = require('electron');

const crypto = require('crypto');
const fs = require('fs');
const fsOriginal = require('original-fs');
const http = require('http');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const i18next = require('i18next');

const { GOOGLE_DRIVE_CLIENT_ID = '', GOOGLE_DRIVE_CLIENT_SECRET = '', GOOGLE_DRIVE_API_KEY = '' } = require('../secret_config');

// Google does not treat a desktop app's secret as one; it only names the app
const client = { id: GOOGLE_DRIVE_CLIENT_ID, secret: GOOGLE_DRIVE_CLIENT_SECRET };

// Only files this app created, and folders the user picked for it, are visible to it
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const ROOT_NAME = 'Game Save Manager';
// On the app's folder, so every device finds it wherever it is moved and however it is renamed
const ROOT_MARK = { gsm: 'root' };
const FOLDER_TYPE = 'application/vnd.google-apps.folder';
const CHUNK_SIZE = 8 * 1024 * 1024;  // resumable uploads take multiples of 256 KB
const SIGN_IN_TIMEOUT = 5 * 60 * 1000;
const RETRIES = 5;

const endpoints = {
    auth: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    revoke: 'https://oauth2.googleapis.com/revoke',
    api: 'https://www.googleapis.com/drive/v3',
    upload: 'https://www.googleapis.com/upload/drive/v3',
};

// Tests and development runs can aim the connector at a stand-in server; a packaged app never does
if (!app.isPackaged && process.env.GSM_TEST_GOOGLE) {
    const server = process.env.GSM_TEST_GOOGLE;
    Object.assign(endpoints, {
        auth: `${server}/auth`, token: `${server}/token`, revoke: `${server}/revoke`,
        api: `${server}/drive/v3`, upload: `${server}/upload/drive/v3`,
    });
    client.id = 'test-client';
}

let pendingSignIn = null;

// Electron's fetch goes through the system proxy, which a plain Node request would ignore
const request = (url, options) => (net && net.fetch ? net.fetch(url, options) : fetch(url, options));
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const base64Url = (buffer) => buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function signInRequired() {
    const error = new Error(i18next.t('cloud.sign_in_expired'));
    error.signInRequired = true;
    return error;
}

// ======================================================================
// Sign-in
// ======================================================================
const tokenPath = () => path.join(app.getPath('userData'), 'GSM Settings', 'cloud_google.dat');

function loadTokens() {
    try {
        const stored = fsOriginal.readFileSync(tokenPath());
        return JSON.parse(safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(stored) : stored.toString());
    } catch {
        return null;
    }
}

function saveTokens(tokens) {
    const text = JSON.stringify(tokens);
    fsOriginal.writeFileSync(tokenPath(), safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(text) : text);
}

async function tokenRequest(parameters) {
    const response = await request(endpoints.token, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: client.id, client_secret: client.secret, ...parameters }).toString(),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
        // Revoked, or expired as a test-mode sign-in does after a week
        if (body.error === 'invalid_grant') throw signInRequired();
        throw new Error(body.error_description || body.error || `Google sign-in failed (${response.status})`);
    }
    return body;
}

// One trip to the browser at a time: a listener on this machine waits for it to come back,
// until it answers, the user cancels in the app, or the time is up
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

// Every page the browser shows for the app looks the same: its name, a mark for how things stand,
// a line saying so and a quieter one below. A script on the page changes them through show().
const MARKS = {
    working: '<circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-dasharray="40 100"/>',
    done: '<circle cx="12" cy="12" r="11" fill="currentColor"/><path d="M7 12.5l3.2 3.2L17 9" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>',
    stopped: '<circle cx="12" cy="12" r="11" fill="currentColor"/><path d="M12 6.8v6.4" stroke="#fff" stroke-width="2.2" stroke-linecap="round"/><circle cx="12" cy="16.8" r="1.3" fill="#fff"/>',
};

function page({ state, title, detail = '', script = '' }) {
    return `<!DOCTYPE html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${ROOT_NAME}</title>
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
    <header>${logo && `<img src="data:image/svg+xml;base64,${logo}" alt="">`}${ROOT_NAME}</header>
    ${Object.entries(MARKS).map(([name, shape]) => `<svg class="${name}" viewBox="0 0 24 24">${shape}</svg>`).join('')}
    <h1 id="title">${title}</h1>
    <p id="detail">${detail}</p>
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

async function signIn() {
    const verifier = base64Url(crypto.randomBytes(48));
    const state = base64Url(crypto.randomBytes(16));

    let redirectUri;
    const code = await browserTrip((url, res, resolve, reject) => {
        if (url.searchParams.get('state') !== state) {
            res.writeHead(400).end();
            return;
        }

        const granted = url.searchParams.get('code');
        res.writeHead(200, HTML).end(page({
            state: granted ? 'done' : 'stopped',
            title: i18next.t(granted ? 'cloud.sign_in_done' : 'cloud.sign_in_cancelled'),
            detail: i18next.t('cloud.close_tab'),
        }));
        granted ? resolve(granted) : reject(new Error(url.searchParams.get('error') || 'access_denied'));
    }, (port) => {
        redirectUri = `http://127.0.0.1:${port}`;
        shell.openExternal(`${endpoints.auth}?${new URLSearchParams({
            client_id: client.id,
            redirect_uri: redirectUri,
            response_type: 'code',
            scope: SCOPE,
            state,
            code_challenge: base64Url(crypto.createHash('sha256').update(verifier).digest()),
            code_challenge_method: 'S256',
        })}`);
    });

    const granted = await tokenRequest({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri });
    return { refresh: granted.refresh_token, access: granted.access_token, expires: Date.now() + granted.expires_in * 1000 };
}

// Google's folder picker, on a page served from this machine and opened in the browser. It runs on
// the sign-in the app already holds, and the folder picked there becomes one the app may use.
function pickFolder(accessToken) {
    const settings = {
        token: accessToken,
        key: GOOGLE_DRIVE_API_KEY,
        // The Drive "app id" is the Cloud project's number, which every client id of the project begins with
        appId: client.id.split('-')[0],
        locale: (i18next.language || 'en').replace('_', '-'),
        title: i18next.t('cloud.picker_title'),
        picked: i18next.t('cloud.folder_picked'),
        none: i18next.t('cloud.no_folder_chosen'),
        failed: i18next.t('cloud.picker_failed'),
        close: i18next.t('cloud.close_tab'),
    };
    const picker = page({
        state: 'working',
        title: i18next.t('cloud.picker_loading'),
        script: `const settings = ${JSON.stringify(settings).replace(/</g, '\\u003c')};
// Tells the app, which is waiting, how it ended
const finish = (answer, state, title) => { fetch(location.pathname + '/done?' + new URLSearchParams(answer)); show(state, title, settings.close); };
const start = () => gapi.load('picker', () => {
    try {
        // My Drive as a list of folders; one click selects a folder, a double click opens it
        const view = new google.picker.DocsView(google.picker.ViewId.DOCS).setParent('root').setIncludeFolders(true)
            .setSelectFolderEnabled(true).setMimeTypes('${FOLDER_TYPE}').setMode(google.picker.DocsViewMode.LIST);
        const builder = new google.picker.PickerBuilder().addView(view)
            .setOAuthToken(settings.token).setAppId(settings.appId).setLocale(settings.locale).setTitle(settings.title)
            .setCallback((data) => {
                const action = data[google.picker.Response.ACTION];
                if (action === google.picker.Action.PICKED) {
                    finish({ id: data[google.picker.Response.DOCUMENTS][0][google.picker.Document.ID] }, 'done', settings.picked);
                } else if (action === google.picker.Action.CANCEL) {
                    finish({ error: 'none' }, 'stopped', settings.none);
                }
            });
        if (settings.key) builder.setDeveloperKey(settings.key);
        builder.build().setVisible(true);
        show('working', settings.title);
    } catch (error) {
        finish({ error: 'failed' }, 'stopped', settings.failed);
    }
});`,
    }) + `<script async defer src="https://apis.google.com/js/api.js" onload="start()" onerror="finish({ error: 'failed' }, 'stopped', settings.failed)"></script>`;

    // Only the tab opened here knows the page's address
    const secret = base64Url(crypto.randomBytes(16));
    return browserTrip((url, res, resolve, reject) => {
        if (url.pathname === `/${secret}`) {
            res.writeHead(200, HTML).end(picker);
        } else if (url.pathname === `/${secret}/done`) {
            res.writeHead(204, { Connection: 'close' }).end();
            const id = url.searchParams.get('id');
            id ? resolve(id) : reject(new Error(i18next.t(url.searchParams.get('error') === 'failed' ? 'cloud.picker_failed' : 'cloud.no_folder_chosen')));
        } else {
            res.writeHead(404).end();
        }
    }, port => shell.openExternal(`http://localhost:${port}/${secret}`));
}

// ======================================================================
// The connector
// ======================================================================
module.exports = function googleDriveConnector() {
    let tokens = loadTokens();  // the sign-in, with the app's folder: root is its id, folder what to call it
    let index = null;  // key -> { id, folder } for everything under the app's folder, as last listed

    async function accessToken() {
        if (!tokens || !tokens.refresh) throw signInRequired();

        if (!tokens.access || Date.now() > tokens.expires - 60000) {
            const renewed = await tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refresh });
            tokens = { ...tokens, access: renewed.access_token, expires: Date.now() + renewed.expires_in * 1000 };
            saveTokens(tokens);
        }
        return tokens.access;
    }

    // One authorised call, retried when Google asks to slow down or stumbles
    async function call(url, options = {}, accept = [200]) {
        for (let attempt = 0; ; attempt++) {
            const response = await request(url, {
                ...options,
                headers: { ...options.headers, Authorization: `Bearer ${await accessToken()}` },
            });
            if (accept.includes(response.status)) return response;

            const body = await response.text();
            if (response.status === 401 && attempt === 0) {
                tokens.access = null;  // rejected early: get a fresh one and try once more
                continue;
            }
            const throttled = response.status === 429 || response.status >= 500 || (response.status === 403 && /rateLimitExceeded/i.test(body));
            if (!throttled || attempt >= RETRIES) {
                let message = `Google Drive answered ${response.status}`;
                try {
                    message = JSON.parse(body).error.message || message;
                } catch { }
                throw new Error(message);
            }
            await sleep(Math.min(30000, 500 * 2 ** attempt));
        }
    }

    const json = async (url, options, accept) => (await call(url, options, accept)).json();
    const sendJson = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    async function createFolder(name, parentId, appProperties) {
        return (await json(`${endpoints.api}/files?fields=id`,
            sendJson('POST', { name, mimeType: FOLDER_TYPE, parents: parentId ? [parentId] : undefined, appProperties }))).id;
    }

    const update = (id, parameters, body = {}) =>
        json(`${endpoints.api}/files/${id}?${new URLSearchParams({ ...parameters, fields: 'id' })}`, sendJson('PATCH', body));

    const MARKED = `appProperties has { key='gsm' and value='${ROOT_MARK.gsm}' }`;
    const folders = async (condition) => (await json(`${endpoints.api}/files?${new URLSearchParams({
        q: `${condition} and mimeType = '${FOLDER_TYPE}' and trashed = false`, orderBy: 'createdTime', fields: 'files(id)',
    })}`)).files;

    // The app's folder: the marked one wherever it sits, else one of its name at the top of the Drive
    // from before folders were marked, else a new one there. The oldest wins if two devices each made one.
    async function rootId() {
        if (tokens.root) return tokens.root;

        const [found] = [...await folders(MARKED), ...await folders(`name = '${ROOT_NAME}' and 'root' in parents`)];

        tokens = { ...tokens, root: found ? found.id : await createFolder(ROOT_NAME, null, ROOT_MARK), folder: null };
        saveTokens(tokens);
        return tokens.root;
    }

    // Drive addresses files by id, so the whole tree is read once and keys are rebuilt from parents
    async function list() {
        let root = await rootId();
        const entries = [];
        let pageToken;
        do {
            const page = await json(`${endpoints.api}/files?${new URLSearchParams({
                q: 'trashed = false',
                fields: 'nextPageToken, files(id, name, mimeType, parents, size, modifiedTime, md5Checksum, appProperties)',
                pageSize: '1000',
                ...(pageToken && { pageToken }),
            })}`);
            entries.push(...page.files);
            pageToken = page.nextPageToken;
        } while (pageToken);

        const byId = new Map(entries.map(entry => [entry.id, entry]));
        if (!byId.has(root)) {
            // The app's folder was deleted in Drive: start a new one, and everything uploads again
            tokens = { ...tokens, root: null };
            root = await rootId();
        }

        const folder = byId.get(root);
        if (folder) {
            if (!(folder.appProperties || {}).gsm) await update(root, {}, { appProperties: ROOT_MARK });

            // The parent's name is known only when the user picked that folder for the app
            const parent = byId.get((folder.parents || [])[0]);
            const shown = { name: folder.name, parent: parent ? parent.name : null };
            if (JSON.stringify(shown) !== JSON.stringify(tokens.folder)) {
                tokens = { ...tokens, folder: shown };
                saveTokens(tokens);
            }
        }
        const keyOf = (entry) => {
            const names = [];
            for (let current = entry; current; current = byId.get((current.parents || [])[0])) {
                if (current.id === root) return names.join('/');
                names.unshift(current.name);
                if (names.length > 20) break;
            }
            return null;  // not under the app's folder
        };

        index = new Map();
        const files = new Map();
        const folders = [];
        for (const entry of entries) {
            const key = keyOf(entry);
            if (!key) continue;

            if (entry.mimeType === FOLDER_TYPE) {
                if (!index.has(key)) {
                    index.set(key, { id: entry.id, folder: true });
                    folders.push({ key, folder: true });
                }
                continue;
            }
            // Drive allows two files of one name in a folder: the later one is the file
            const modified = Date.parse(entry.modifiedTime) || 0;
            if (files.has(key) && files.get(key).modified >= modified) continue;
            index.set(key, { id: entry.id });
            files.set(key, { key, size: Number(entry.size) || 0, modified, version: entry.md5Checksum || entry.modifiedTime });
        }
        return [...files.values(), ...folders];
    }

    async function known(key) {
        if (!index) await list();
        return index.get(key);
    }

    async function folderId(key) {
        if (!key) return rootId();

        const existing = await known(key);
        if (existing) return existing.id;

        const parts = key.split('/');
        const id = await createFolder(parts[parts.length - 1], await folderId(parts.slice(0, -1).join('/')));
        index.set(key, { id, folder: true });
        return id;
    }

    // A file appears in Drive only when its last byte has arrived, so no reader sees half of one
    async function put(key, size, read, onProgress = () => { }, signal) {
        const existing = await known(key);
        const parts = key.split('/');
        const session = (await call(
            `${endpoints.upload}/files${existing ? `/${existing.id}` : ''}?uploadType=resumable&fields=id,md5Checksum,modifiedTime`,
            {
                method: existing ? 'PATCH' : 'POST',
                headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Length': String(size) },
                body: JSON.stringify(existing ? {} : { name: parts[parts.length - 1], parents: [await folderId(parts.slice(0, -1).join('/'))] }),
                signal,
            })).headers.get('location');

        // 308 means "received up to here, send the rest"
        const received = (response) => {
            const range = /bytes=0-(\d+)/.exec(response.headers.get('range') || '');
            return range ? Number(range[1]) + 1 : 0;
        };

        let sent = 0;
        for (let failures = 0; ;) {
            if (signal) signal.throwIfAborted();

            const length = Math.min(CHUNK_SIZE, size - sent);
            let response;
            try {
                response = await request(session, {
                    method: 'PUT',
                    headers: { 'Content-Range': size === 0 ? 'bytes */0' : `bytes ${sent}-${sent + length - 1}/${size}` },
                    body: await read(sent, length),
                    signal,
                });
            } catch (error) {
                // The connection dropped: ask how much arrived and carry on from there
                if ((signal && signal.aborted) || ++failures > RETRIES) throw error;
                await sleep(Math.min(30000, 500 * 2 ** failures));
                response = await request(session, { method: 'PUT', headers: { 'Content-Range': `bytes */${size}` } });
            }

            if (response.status === 200 || response.status === 201) {
                onProgress(size - sent);
                const file = await response.json();
                index.set(key, { id: file.id });
                return { version: file.md5Checksum || file.modifiedTime };
            }
            if (response.status === 308) {
                const next = received(response);
                if (next <= sent && ++failures > RETRIES) throw new Error('Google Drive stopped accepting the upload');
                onProgress(Math.max(0, next - sent));
                sent = next;
                continue;
            }
            if (response.status >= 500 && ++failures <= RETRIES) {
                await sleep(Math.min(30000, 500 * 2 ** failures));
                continue;
            }
            throw new Error(`Google Drive answered ${response.status} during an upload`);
        }
    }

    async function content(key, signal) {
        const entry = await known(key);
        if (!entry) throw new Error(`${key} is not in Google Drive`);
        return call(`${endpoints.api}/files/${entry.id}?alt=media`, { signal });
    }

    return {
        // interactive opens the browser when nobody is signed in; a background sync never does
        async check({ interactive = false } = {}) {
            if (!client.id) throw new Error(i18next.t('cloud.google_unavailable'));

            if (!tokens || !tokens.refresh) {
                if (!interactive) throw signInRequired();
                tokens = await signIn();
                saveTokens(tokens);
            }
            await rootId();
            const about = await json(`${endpoints.api}/about?fields=${encodeURIComponent('user(emailAddress)')}`);
            return { account: about.user.emailAddress };
        },

        // Moves the app's folder, contents and all, into a folder the user picks in the browser,
        // or back to the top of the Drive, which Google's picker cannot offer
        async chooseFolder({ top = false } = {}) {
            const root = await rootId();
            const target = top ? 'root' : await pickFolder(await accessToken());

            if (!index) await list();
            if (target === root || [...index.values()].some(entry => entry.id === target)) {
                throw new Error(i18next.t('cloud.folder_inside_itself'));
            }
            // "root" is a name for the top of the Drive: its own id is not given to the app, so it is asked what is there
            const there = top && (await folders(`${MARKED} and 'root' in parents`)).some(folder => folder.id === root);
            const { parents = [] } = await json(`${endpoints.api}/files/${root}?fields=parents`);
            if (!there && !parents.includes(target)) {
                await update(root, { addParents: target, removeParents: parents.join(',') });
            }
            await list();
        },

        // What to show for where the backups are; null until the folder is known
        where() {
            if (!tokens || !tokens.root) return null;
            return { name: ROOT_NAME, parent: null, ...tokens.folder, url: `https://drive.google.com/drive/folders/${tokens.root}` };
        },

        async disconnect() {
            const refresh = tokens && tokens.refresh;
            tokens = null;
            index = null;
            await fsOriginal.promises.rm(tokenPath(), { force: true });
            if (refresh) {
                await request(`${endpoints.revoke}?token=${encodeURIComponent(refresh)}`, { method: 'POST' }).catch(() => { });
            }
        },

        list,

        async read(key) {
            return Buffer.from(await (await content(key)).arrayBuffer());
        },

        write(key, data) {
            const buffer = Buffer.from(data);
            return put(key, buffer.length, (offset, length) => buffer.subarray(offset, offset + length));
        },

        async upload(key, filePath, onProgress, signal) {
            const file = await fsOriginal.promises.open(filePath, 'r');
            try {
                const { size } = await file.stat();
                return await put(key, size, async (offset, length) => {
                    const chunk = Buffer.alloc(length);
                    await file.read(chunk, 0, length, offset);
                    return chunk;
                }, onProgress, signal);
            } finally {
                await file.close();
            }
        },

        async download(key, filePath, onProgress = () => { }, signal) {
            const response = await content(key, signal);
            await pipeline(
                Readable.fromWeb(response.body),
                async function* (source) {
                    for await (const chunk of source) {
                        onProgress(chunk.length);
                        yield chunk;
                    }
                },
                fsOriginal.createWriteStream(filePath),
                { signal });
        },

        // A file, or a folder with everything in it; gone for good, not to the bin
        async remove(key) {
            const entry = await known(key);
            if (!entry) return;

            await call(`${endpoints.api}/files/${entry.id}`, { method: 'DELETE' }, [204, 404]);
            for (const other of [...index.keys()]) {
                if (other === key || other.startsWith(`${key}/`)) index.delete(other);
            }
        },
    };
};

module.exports.cancelSignIn = () => {
    if (pendingSignIn) pendingSignIn();
};
