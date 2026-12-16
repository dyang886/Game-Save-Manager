const { app, net, safeStorage, shell } = require('electron');

const crypto = require('crypto');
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

// Opens the browser and waits for Google to send it back to a listener on this machine.
// With pick, Google also has the user choose a folder there, which the app may then use.
async function signIn({ pick = false, account } = {}) {
    if (pendingSignIn) pendingSignIn();  // one browser round trip at a time

    const verifier = base64Url(crypto.randomBytes(48));
    const state = base64Url(crypto.randomBytes(16));

    let redirectUri;
    const answer = await new Promise((resolve, reject) => {
        const server = http.createServer((req, res) => {
            const url = new URL(req.url, 'http://127.0.0.1');
            const code = url.searchParams.get('code');
            const returned = url.searchParams.get('state');
            // Google does not promise to return the state after a pick; PKCE still ties the code to this request
            const ours = returned === state || (pick && returned === null && Boolean(code || url.searchParams.get('error')));
            if (!ours) {
                res.writeHead(400).end();
                return;
            }

            const picked = (url.searchParams.get('picked_file_ids') || '').split(',').filter(Boolean);
            const message = !code ? 'cloud.sign_in_cancelled' : !pick ? 'cloud.sign_in_done' : picked.length > 0 ? 'cloud.folder_picked' : 'cloud.no_folder_chosen';
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<!DOCTYPE html><meta charset="utf-8"><title>${ROOT_NAME}</title><body style="font-family:sans-serif;text-align:center;margin-top:20vh">`
                + `<h2>${i18next.t(message)}</h2>`);
            finish();
            code ? resolve({ code, picked }) : reject(new Error(url.searchParams.get('error') || 'access_denied'));
        });
        const timer = setTimeout(() => {
            finish();
            reject(new Error(i18next.t('cloud.sign_in_timeout')));
        }, SIGN_IN_TIMEOUT);
        const finish = () => {
            clearTimeout(timer);
            pendingSignIn = null;
            server.close();
        };
        pendingSignIn = () => {
            finish();
            reject(new Error(i18next.t('cloud.sign_in_cancelled')));
        };

        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            redirectUri = `http://127.0.0.1:${server.address().port}`;
            const parameters = new URLSearchParams({
                client_id: client.id,
                redirect_uri: redirectUri,
                response_type: 'code',
                scope: SCOPE,
                state,
                code_challenge: base64Url(crypto.createHash('sha256').update(verifier).digest()),
                code_challenge_method: 'S256',
                ...(pick && {
                    prompt: 'consent',
                    access_type: 'offline',
                    trigger_onepick: 'true',
                    allow_folder_selection: 'true',
                    // Without it a click only opens a folder; choosing several is what gives the picker a confirm step
                    allow_multiple: 'true',
                    mimetypes: FOLDER_TYPE,
                    ...(account && { login_hint: account }),
                }),
            });
            shell.openExternal(`${endpoints.auth}?${parameters}`);
        });
    });

    const granted = await tokenRequest({ grant_type: 'authorization_code', code: answer.code, code_verifier: verifier, redirect_uri: redirectUri });
    return {
        tokens: { refresh: granted.refresh_token, access: granted.access_token, expires: Date.now() + granted.expires_in * 1000 },
        picked: answer.picked,
    };
}

// TRIAL: Google's picker for websites, on a page served from this machine and opened in the browser.
// It runs on the sign-in the app already holds, so nobody is asked to consent again.
function webPick(accessToken) {
    const secret = base64Url(crypto.randomBytes(16));
    // The Drive "app id" is the Cloud project's number, which is how every client id of the project begins
    const config = { token: accessToken, key: GOOGLE_DRIVE_API_KEY, appId: client.id.split('-')[0] };
    const page = `<!DOCTYPE html><meta charset="utf-8"><title>${ROOT_NAME}</title>
<body style="font-family:sans-serif;text-align:center;margin-top:12vh">
<h2 id="status">Loading Google's folder picker...</h2>
<pre id="detail" style="color:#b00020;white-space:pre-wrap"></pre>
<script>
const config = ${JSON.stringify(config)};
const say = (text, detail) => { document.getElementById('status').textContent = text; document.getElementById('detail').textContent = detail || ''; };
const done = (answer) => fetch(location.pathname + '/done?' + new URLSearchParams(answer));
window.onerror = (message) => say('The picker could not start', String(message));
function start() {
    gapi.load('picker', () => {
        try {
            const FOLDER = 'application/vnd.google-apps.folder';
            // Two views to compare: My Drive as a tree, and every folder in one list
            const tree = new google.picker.DocsView(google.picker.ViewId.DOCS).setParent('root').setIncludeFolders(true)
                .setSelectFolderEnabled(true).setMimeTypes(FOLDER).setMode(google.picker.DocsViewMode.LIST);
            const flat = new google.picker.DocsView(google.picker.ViewId.FOLDERS).setSelectFolderEnabled(true).setMode(google.picker.DocsViewMode.LIST);
            const builder = new google.picker.PickerBuilder().addView(tree).addView(flat)
                .setOAuthToken(config.token).setAppId(config.appId).setTitle('Choose a folder for Game Save Manager')
                .setCallback((data) => {
                    const action = data[google.picker.Response.ACTION];
                    if (action === google.picker.Action.PICKED) {
                        const folder = data[google.picker.Response.DOCUMENTS][0];
                        done({ id: folder[google.picker.Document.ID] });
                        say('Folder chosen: ' + folder[google.picker.Document.NAME] + '. You can close this tab and return to Game Save Manager.');
                    } else if (action === google.picker.Action.CANCEL) {
                        done({ error: 'cancelled' });
                        say('Nothing was chosen. You can close this tab.');
                    }
                });
            if (config.key) builder.setDeveloperKey(config.key);
            builder.build().setVisible(true);
            say(config.key ? '' : 'Running without an API key');
        } catch (error) {
            say('The picker could not start', error.stack || String(error));
        }
    });
}
</script>
<script async defer src="https://apis.google.com/js/api.js" onload="start()" onerror="say('Could not load Google\\'s picker script')"></script>`;

    if (pendingSignIn) pendingSignIn();
    return new Promise((resolve, reject) => {
        const server = http.createServer((req, res) => {
            const url = new URL(req.url, 'http://localhost');
            if (url.pathname === `/${secret}`) {
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
                res.end(page);
            } else if (url.pathname === `/${secret}/done`) {
                res.writeHead(204).end();
                finish();
                url.searchParams.get('id') ? resolve(url.searchParams.get('id')) : reject(new Error(i18next.t('cloud.no_folder_chosen')));
            } else {
                res.writeHead(404).end();
            }
        });
        const timer = setTimeout(() => {
            finish();
            reject(new Error(i18next.t('cloud.sign_in_timeout')));
        }, SIGN_IN_TIMEOUT);
        const finish = () => {
            clearTimeout(timer);
            pendingSignIn = null;
            server.close();
        };
        pendingSignIn = () => {
            finish();
            reject(new Error(i18next.t('cloud.sign_in_cancelled')));
        };

        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = `http://localhost:${server.address().port}/${secret}`;
            console.log(`Web picker trial: page served on port ${server.address().port}, API key ${GOOGLE_DRIVE_API_KEY ? 'set' : 'not set'}, app id ${config.appId}`);
            shell.openExternal(address);
        });
    });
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
        for (const entry of entries) {
            const key = keyOf(entry);
            if (!key) continue;

            if (entry.mimeType === FOLDER_TYPE) {
                if (!index.has(key)) index.set(key, { id: entry.id, folder: true });
                continue;
            }
            // Drive allows two files of one name in a folder: the later one is the file
            const modified = Date.parse(entry.modifiedTime) || 0;
            if (files.has(key) && files.get(key).modified >= modified) continue;
            index.set(key, { id: entry.id });
            files.set(key, { key, size: Number(entry.size) || 0, modified, version: entry.md5Checksum || entry.modifiedTime });
        }
        return [...files.values()];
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

    // Google's picker for desktop apps: a sign-in round trip in which the user also picks a folder
    async function consentPick(account) {
        const { tokens: fresh, picked } = await signIn({ pick: true, account });
        if (picked.length === 0) throw new Error(i18next.t('cloud.no_folder_chosen'));

        const previous = tokens;
        tokens = { ...previous, ...fresh, refresh: fresh.refresh || previous.refresh };
        try {
            const about = await json(`${endpoints.api}/about?fields=${encodeURIComponent('user(emailAddress)')}`);
            if (about.user.emailAddress !== account) {
                // Signed in as someone else in the browser: that Drive is not the one in sync
                if (fresh.refresh) request(`${endpoints.revoke}?token=${encodeURIComponent(fresh.refresh)}`, { method: 'POST' }).catch(() => { });
                throw new Error(i18next.t('cloud.different_account'));
            }
        } catch (error) {
            tokens = previous;
            throw error;
        }
        saveTokens(tokens);
        return picked;
    }

    return {
        // interactive opens the browser when nobody is signed in; a background sync never does
        async check({ interactive = false } = {}) {
            if (!client.id) throw new Error(i18next.t('cloud.google_unavailable'));

            if (!tokens || !tokens.refresh) {
                if (!interactive) throw signInRequired();
                tokens = (await signIn()).tokens;
                saveTokens(tokens);
            }
            await rootId();
            const about = await json(`${endpoints.api}/about?fields=${encodeURIComponent('user(emailAddress)')}`);
            return { account: about.user.emailAddress };
        },

        // Moves the app's folder, contents and all, into a folder the user picks in the browser,
        // or back to the top of the Drive, which Google's picker cannot offer
        async chooseFolder(account, { top = false, web = false } = {}) {
            const root = await rootId();
            if (top) {
                const atTop = (await folders(`${MARKED} and 'root' in parents`)).some(folder => folder.id === root);
                if (!atTop) {
                    const { parents = [] } = await json(`${endpoints.api}/files/${root}?fields=parents`);
                    await update(root, { addParents: 'root', removeParents: parents.join(',') });
                }
                await list();
                return;
            }

            const picked = web ? [await webPick(await accessToken())] : await consentPick(account);

            if (!index) await list();
            if (picked[0] === root || [...index.values()].some(entry => entry.id === picked[0])) {
                throw new Error(i18next.t('cloud.folder_inside_itself'));
            }
            const { parents = [] } = await json(`${endpoints.api}/files/${root}?fields=parents`);
            if (!parents.includes(picked[0])) {
                await update(root, { addParents: picked[0], removeParents: parents.join(',') });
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

module.exports.available = () => Boolean(client.id);
module.exports.cancelSignIn = () => {
    if (pendingSignIn) pendingSignIn();
};
