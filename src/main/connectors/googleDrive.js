const { app, shell } = require('electron');

const fsOriginal = require('original-fs');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const i18next = require('i18next');

const { GOOGLE_DRIVE_CLIENT_ID = '', GOOGLE_DRIVE_CLIENT_SECRET = '' } = require('../secret_config');
const { APP_NAME, request, sleep, signInRequired, tokenStore, pkce, browserTrip, HTML, page } = require('./shared');

// Google does not treat a desktop app's secret as secret
const client = { id: GOOGLE_DRIVE_CLIENT_ID, secret: GOOGLE_DRIVE_CLIENT_SECRET };

// Only files this app created or the user picked
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const ROOT_NAME = APP_NAME;
// Marks the app's folder, so it is found wherever it is moved or renamed
const ROOT_MARK = { gsm: 'root' };
const FOLDER_TYPE = 'application/vnd.google-apps.folder';
const CHUNK_SIZE = 8 * 1024 * 1024;  // a multiple of 256 KB
const RETRIES = 5;

const endpoints = {
    auth: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    revoke: 'https://oauth2.googleapis.com/revoke',
    api: 'https://www.googleapis.com/drive/v3',
    upload: 'https://www.googleapis.com/upload/drive/v3',
};

// A stand-in server for tests, never in a packaged app
if (!app.isPackaged && process.env.GSM_TEST_GOOGLE) {
    const server = process.env.GSM_TEST_GOOGLE;
    Object.assign(endpoints, {
        auth: `${server}/auth`, token: `${server}/token`, revoke: `${server}/revoke`,
        api: `${server}/drive/v3`, upload: `${server}/upload/drive/v3`,
    });
    client.id = 'test-client';
}

// ======================================================================
// Sign-in
// ======================================================================
const store = tokenStore('cloud_google.dat');

async function tokenRequest(parameters) {
    const response = await request(endpoints.token, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: client.id, client_secret: client.secret, ...parameters }).toString(),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
        // Revoked, or expired (test-mode sign-ins last a week)
        if (body.error === 'invalid_grant') throw signInRequired();
        throw new Error(body.error_description || body.error || `Google sign-in failed (${response.status})`);
    }
    return body;
}

async function signIn() {
    const { verifier, challenge, state } = pkce();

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
            code_challenge: challenge,
            code_challenge_method: 'S256',
        })}`);
    });

    const granted = await tokenRequest({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri });
    return { refresh: granted.refresh_token, access: granted.access_token, expires: Date.now() + granted.expires_in * 1000 };
}

// Google's folder picker, served from this machine on the existing sign-in
function pickFolder(accessToken) {
    const settings = {
        token: accessToken,
        // The Drive app id is the Cloud project number, which prefixes the client id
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
const finish = (answer, state, title) => { fetch(location.pathname + '/done?' + new URLSearchParams(answer)); show(state, title, settings.close); };
const start = () => gapi.load('picker', () => {
    try {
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
        builder.build().setVisible(true);
        show('working', settings.title);
    } catch (error) {
        finish({ error: 'failed' }, 'stopped', settings.failed);
    }
});`,
    }) + `<script async defer src="https://apis.google.com/js/api.js" onload="start()" onerror="finish({ error: 'failed' }, 'stopped', settings.failed)"></script>`;

    // A secret path, so only the opened tab finds the page
    const secret = pkce().state;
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
    let tokens = store.load();  // also holds the app folder's id (root) and display name (folder)
    let index = null;  // key -> { id, folder }, as last listed

    async function accessToken() {
        if (!tokens || !tokens.refresh) throw signInRequired();

        if (!tokens.access || Date.now() > tokens.expires - 60000) {
            const renewed = await tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refresh });
            tokens = { ...tokens, access: renewed.access_token, expires: Date.now() + renewed.expires_in * 1000 };
            store.save(tokens);
        }
        return tokens.access;
    }

    // Retries throttling and server errors
    async function call(url, options = {}, accept = [200]) {
        for (let attempt = 0; ; attempt++) {
            const response = await request(url, {
                ...options,
                headers: { ...options.headers, Authorization: `Bearer ${await accessToken()}` },
            });
            if (accept.includes(response.status)) return response;

            const body = await response.text();
            if (response.status === 401 && attempt === 0) {
                tokens.access = null;  // revoked early: renew once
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

    // The marked folder, else an unmarked one at the top from older versions, else a new one; the oldest wins
    async function rootId() {
        // Connected in settings, but the sign-in file is gone or unreadable
        if (!tokens) throw signInRequired();
        if (tokens.root) return tokens.root;

        const [found] = [...await folders(MARKED), ...await folders(`name = '${ROOT_NAME}' and 'root' in parents`)];

        tokens = { ...tokens, root: found ? found.id : await createFolder(ROOT_NAME, null, ROOT_MARK), folder: null };
        store.save(tokens);
        return tokens.root;
    }

    // Drive addresses files by id: read the tree once and rebuild paths from parents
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
            // Deleted in Drive: start a new folder
            tokens = { ...tokens, root: null };
            root = await rootId();
        }

        const folder = byId.get(root);
        if (folder) {
            if (!(folder.appProperties || {}).gsm) await update(root, {}, { appProperties: ROOT_MARK });

            // The parent is only visible when the user picked it
            const parent = byId.get((folder.parents || [])[0]);
            const shown = { name: folder.name, parent: parent ? parent.name : null };
            if (JSON.stringify(shown) !== JSON.stringify(tokens.folder)) {
                tokens = { ...tokens, folder: shown };
                store.save(tokens);
            }
        }
        const keyOf = (entry) => {
            const names = [];
            for (let current = entry; current; current = byId.get((current.parents || [])[0])) {
                if (current.id === root) return names.join('/');
                names.unshift(current.name);
                if (names.length > 20) break;
            }
            return null;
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
            // Drive allows duplicate names; the later file wins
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

    // Resumable: the file appears only once complete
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
                // Dropped: ask how much arrived and resume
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
        // Only an interactive check opens the browser
        async check({ interactive = false } = {}) {
            if (!client.id) throw new Error(i18next.t('cloud.storage_unavailable', { storage: i18next.t('cloud.storage_googleDrive') }));

            if (!tokens || !tokens.refresh) {
                if (!interactive) throw signInRequired();
                tokens = await signIn();
                store.save(tokens);
            }
            await rootId();
            const about = await json(`${endpoints.api}/about?fields=${encodeURIComponent('user(emailAddress)')}`);
            return { account: about.user.emailAddress };
        },

        // Moves the app's folder into one picked in the browser, or to the root, which the picker cannot offer
        async chooseFolder({ top = false } = {}) {
            const root = await rootId();
            const target = top ? 'root' : await pickFolder(await accessToken());

            if (!index) await list();
            if (target === root || [...index.values()].some(entry => entry.id === target)) {
                throw new Error(i18next.t('cloud.folder_inside_itself'));
            }
            // The root's id is hidden from this scope, so check what is at the top
            const there = top && (await folders(`${MARKED} and 'root' in parents`)).some(folder => folder.id === root);
            const { parents = [] } = await json(`${endpoints.api}/files/${root}?fields=parents`);
            if (!there && !parents.includes(target)) {
                await update(root, { addParents: target, removeParents: parents.join(',') });
            }
            await list();
        },

        where() {
            if (!tokens || !tokens.root) return null;
            return { name: ROOT_NAME, parent: null, ...tokens.folder, url: `https://drive.google.com/drive/folders/${tokens.root}` };
        },

        async disconnect() {
            const refresh = tokens && tokens.refresh;
            tokens = null;
            index = null;
            await store.clear();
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

        // Deletes permanently, folders with their contents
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
