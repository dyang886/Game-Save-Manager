const { app, shell } = require('electron');

const fsOriginal = require('original-fs');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const i18next = require('i18next');

const { GOOGLE_DRIVE_CLIENT_ID = '', GOOGLE_DRIVE_CLIENT_SECRET = '' } = require('../secret_config');
const { APP_NAME, request, sleep, signInRequired, tokenStore, pkce, browserTrip, chooseFolderInBrowser, HTML, page } = require('./shared');

// Google does not treat a desktop app's secret as secret
const client = { id: GOOGLE_DRIVE_CLIENT_ID, secret: GOOGLE_DRIVE_CLIENT_SECRET };

// Full Drive access, so Change Folder can list and make folders anywhere
const SCOPE = 'https://www.googleapis.com/auth/drive';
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
        granted ? resolve(granted) : reject(new Error(i18next.t('cloud.sign_in_cancelled')));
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
    // Google's consent screen lets the user untick Drive access
    if (!(granted.scope || '').split(' ').includes(SCOPE)) {
        throw new Error(i18next.t('cloud.access_not_allowed', { storage: i18next.t('cloud.storage_googleDrive') }));
    }
    return { refresh: granted.refresh_token, access: granted.access_token, expires: Date.now() + granted.expires_in * 1000, scope: SCOPE };
}

// ======================================================================
// The connector
// ======================================================================
module.exports = function googleDriveConnector() {
    let tokens = store.load();  // also holds the app folder's id (root) and display name (folder)
    let index = null;  // key -> { id, folder }, as last listed

    async function accessToken() {
        // A sign-in made for other permissions
        if (!tokens || !tokens.refresh || tokens.scope !== SCOPE) throw signInRequired();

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

    // The marked folder, the oldest if there are several, else a new one
    async function rootId() {
        // Connected in settings, but the sign-in file is gone or unreadable
        if (!tokens) throw signInRequired();
        if (tokens.root) return tokens.root;

        const [found] = await folders(MARKED);

        tokens = { ...tokens, root: found ? found.id : await createFolder(ROOT_NAME, null, ROOT_MARK), folder: null };
        store.save(tokens);
        return tokens.root;
    }

    // Everything directly inside these folders, a few dozen folders to a query
    async function children(ids, foldersOnly = false) {
        const found = [];
        for (let at = 0; at < ids.length; at += 40) {
            const inside = ids.slice(at, at + 40).map(id => `'${id}' in parents`).join(' or ');
            let pageToken;
            do {
                const page = await json(`${endpoints.api}/files?${new URLSearchParams({
                    q: `(${inside})${foldersOnly ? ` and mimeType = '${FOLDER_TYPE}'` : ''} and trashed = false`,
                    fields: 'nextPageToken, files(id, name, mimeType, parents, size, modifiedTime, md5Checksum)',
                    pageSize: '1000',
                    ...(pageToken && { pageToken }),
                })}`);
                found.push(...page.files);
                pageToken = page.nextPageToken;
            } while (pageToken);
        }
        return found;
    }

    // The folder's name and the names above it, up to My Drive
    async function remember(folder) {
        const parents = [];
        for (let id = (folder.parents || [])[0]; id && parents.length < 32;) {
            // Out of reach when shared from another account
            const above = await json(`${endpoints.api}/files/${id}?fields=name,parents`).catch(() => null);
            if (!above || !above.parents) break;
            parents.unshift(above.name);
            id = above.parents[0];
        }
        const shown = { name: folder.name, parents };
        if (JSON.stringify(shown) !== JSON.stringify(tokens.folder)) {
            tokens = { ...tokens, folder: shown };
            store.save(tokens);
        }
    }

    // Reads only the app's folder, a level at a time; Drive addresses files by id, so keys are rebuilt from parents
    async function list() {
        let root = await rootId();
        const response = await call(`${endpoints.api}/files/${root}?fields=name,parents,trashed`, {}, [200, 404]);
        let folder = response.status === 200 ? await response.json() : null;
        if (!folder || folder.trashed) {
            // Deleted in Drive: start a new folder
            tokens = { ...tokens, root: null };
            root = await rootId();
            folder = await json(`${endpoints.api}/files/${root}?fields=name,parents`);
        }
        await remember(folder);

        const found = new Map();
        const files = new Map();
        const folders = [];
        const keys = new Map([[root, '']]);
        for (let level = [root], depth = 0; level.length && depth < 20; depth++) {
            const next = [];
            for (const entry of await children(level)) {
                const above = keys.get((entry.parents || []).find(id => keys.has(id)));
                const key = above ? `${above}/${entry.name}` : entry.name;

                if (entry.mimeType === FOLDER_TYPE) {
                    if (keys.has(entry.id)) continue;
                    keys.set(entry.id, key);
                    next.push(entry.id);
                    if (!found.has(key)) {
                        found.set(key, { id: entry.id, folder: true });
                        folders.push({ key, folder: true });
                    }
                    continue;
                }
                // Drive allows duplicate names; the later file wins
                const modified = Date.parse(entry.modifiedTime) || 0;
                if (files.has(key) && files.get(key).modified >= modified) continue;
                found.set(key, { id: entry.id });
                files.set(key, { key, size: Number(entry.size) || 0, modified, version: entry.md5Checksum || entry.modifiedTime });
            }
            level = next;
        }
        index = found;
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

            if (!tokens || !tokens.refresh || tokens.scope !== SCOPE) {
                if (!interactive) throw signInRequired();
                tokens = await signIn();
                store.save(tokens);
            }
            await rootId();
            const about = await json(`${endpoints.api}/about?fields=${encodeURIComponent('user(emailAddress)')}`);
            return { account: about.user.emailAddress };
        },

        // Moves the app's folder to one chosen in the browser, the root included; a marked folder is switched to instead
        async chooseFolder({ moving = () => { } } = {}) {
            const root = await rootId();
            const marked = async (id) => ((await json(`${endpoints.api}/files/${id}?fields=appProperties`)).appProperties || {}).gsm === ROOT_MARK.gsm;
            const target = await chooseFolderInBrowser({
                top: i18next.t('cloud.storage_googleDrive'),
                note: i18next.t('cloud.folder_moves_into', { name: (tokens.folder || {}).name || ROOT_NAME }),
                list: async (id) => {
                    const [found, backups] = await Promise.all([children([id || 'root'], true), id ? marked(id) : false]);
                    return { folders: found.map(({ id: folderId, name }) => ({ id: folderId, name, ...(folderId === root && { app: true }) })), backups };
                },
                make: async (id, name) => {
                    // Drive allows two folders of one name; refused here as elsewhere
                    if ((await children([id || 'root'], true)).some(folder => folder.name === name)) return { error: i18next.t('cloud.folder_name_taken') };
                    return { id: await createFolder(name, id || 'root'), name };
                },
            });

            if (!index) await list();
            if (target === root || [...index.values()].some(entry => entry.id === target)) {
                throw new Error(i18next.t('cloud.folder_inside_itself'));
            }
            if (target !== 'root' && await marked(target)) {
                tokens = { ...tokens, root: target, folder: null };
                store.save(tokens);
                index = null;
                await list();
                return 'switched';
            }
            const destination = target === 'root' ? (await json(`${endpoints.api}/files/root?fields=id`)).id : target;
            const { parents = [] } = await json(`${endpoints.api}/files/${root}?fields=parents`);
            if (!parents.includes(destination)) {
                moving();
                await update(root, { addParents: destination, removeParents: parents.join(',') });
            }
            await list();
        },

        where() {
            if (!tokens || !tokens.root) return null;
            return { name: ROOT_NAME, parents: [], ...tokens.folder, url: `https://drive.google.com/drive/folders/${tokens.root}` };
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
