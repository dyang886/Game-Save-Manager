const { app, shell } = require('electron');

const fsOriginal = require('original-fs');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const i18next = require('i18next');

const { DROPBOX_APP_KEY = '' } = require('../secret_config');
const { APP_NAME, request, sleep, signInRequired, tokenStore, pkce, browserTrip, chooseFolderInBrowser, HTML, page } = require('./shared');

// A public client: no secret
const client = { id: DROPBOX_APP_KEY };

const SCOPE = 'account_info.read files.metadata.read files.metadata.write files.content.read files.content.write';
// Dropbox matches the redirect URI exactly, port included: register http://localhost:47813
const REDIRECT_PORT = 47813;
const SIMPLE_LIMIT = 8 * 1024 * 1024;
const CHUNK = 8 * 1024 * 1024;  // a multiple of 4 MiB
const RETRIES = 5;
// Lets a new device find the folder wherever it was moved
const MARKER = 'game-save-manager.marker';

const endpoints = {
    auth: 'https://www.dropbox.com/oauth2/authorize',
    token: 'https://api.dropboxapi.com/oauth2/token',
    api: 'https://api.dropboxapi.com/2',
    content: 'https://content.dropboxapi.com/2',
};

// A stand-in server for tests, never in a packaged app
if (!app.isPackaged && process.env.GSM_TEST_DROPBOX) {
    const server = process.env.GSM_TEST_DROPBOX;
    Object.assign(endpoints, { auth: `${server}/oauth2/authorize`, token: `${server}/oauth2/token`, api: `${server}/2`, content: `${server}/content/2` });
    client.id = 'test-client';
}

const store = tokenStore('cloud_dropbox.dat');

// Dropbox-API-Arg must be ASCII
const headerArg = (value) => JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
const notFound = (error) => error.status === 409 && /not_found/.test(error.message);
const parentOf = (path) => path.slice(0, path.lastIndexOf('/'));

// ======================================================================
// Sign-in
// ======================================================================
async function tokenRequest(parameters) {
    const response = await request(endpoints.token, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: client.id, ...parameters }).toString(),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
        if (body.error === 'invalid_grant') throw signInRequired();
        throw new Error(body.error_description || body.error || `Dropbox sign-in failed (${response.status})`);
    }
    return body;
}

async function signIn() {
    const { verifier, challenge, state } = pkce();
    const redirectUri = `http://localhost:${REDIRECT_PORT}`;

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
    }, () => shell.openExternal(`${endpoints.auth}?${new URLSearchParams({
        client_id: client.id,
        redirect_uri: redirectUri,
        response_type: 'code',
        token_access_type: 'offline',
        scope: SCOPE,
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
    })}`), REDIRECT_PORT);

    const granted = await tokenRequest({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri });
    return { refresh: granted.refresh_token, access: granted.access_token, expires: Date.now() + granted.expires_in * 1000 };
}

// ======================================================================
// The connector
// ======================================================================
module.exports = function dropboxConnector() {
    let tokens = store.load();  // also holds the folder's id (folderId) and where it was last seen (folder)

    let renewing = null;
    async function renew() {
        const renewed = await tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refresh });
        if (!tokens) return;  // disconnected meanwhile
        tokens = { ...tokens, access: renewed.access_token, expires: Date.now() + renewed.expires_in * 1000 };
        store.save(tokens);
    }

    async function accessToken() {
        if (!tokens || !tokens.refresh) throw signInRequired();
        if (!tokens.access || Date.now() > tokens.expires - 60000) {
            renewing = renewing || renew().finally(() => { renewing = null; });
            await renewing;
        }
        if (!tokens) throw signInRequired();
        return tokens.access;
    }

    // RPC calls take json, content calls arg (and data for uploads). Retries throttling and server errors.
    async function call(url, { json, arg, data, signal } = {}) {
        for (let attempt = 0; ; attempt++) {
            const headers = { Authorization: `Bearer ${await accessToken()}` };
            if (arg !== undefined) headers['Dropbox-API-Arg'] = headerArg(arg);
            if (json !== undefined) headers['Content-Type'] = 'application/json';
            if (data !== undefined) headers['Content-Type'] = 'application/octet-stream';
            const response = await request(url, { method: 'POST', headers, body: json !== undefined ? JSON.stringify(json) : data, signal });
            if (response.ok) return response;

            const text = await response.text();
            if (response.status === 401 && attempt === 0) {
                if (tokens) tokens.access = null;  // revoked early: renew once
                continue;
            }
            if ((response.status === 429 || response.status >= 500) && attempt < RETRIES) {
                // too_many_write_operations asks for a retry after 0 s
                await sleep(Math.min(30000, (Number(response.headers.get('retry-after')) * 1000) || 500 * 2 ** attempt));
                continue;
            }
            let body = {};
            try {
                body = JSON.parse(text);
            } catch { }
            throw Object.assign(new Error(body.error_summary || text || `Dropbox answered ${response.status}`), { status: response.status, error: body.error });
        }
    }

    const rpc = async (endpoint, json, signal) => (await call(`${endpoints.api}/${endpoint}`, { json, signal })).json();

    function remember(meta) {
        const path = meta.path_display;
        const folder = { name: meta.name, parents: parentOf(path).split('/').filter(Boolean), path, lower: meta.path_lower };
        if (tokens && (tokens.folderId !== meta.id || JSON.stringify(folder) !== JSON.stringify(tokens.folder))) {
            tokens = { ...tokens, folderId: meta.id, folder };
            store.save(tokens);
        }
        return folder;
    }

    const markHere = (path) => call(`${endpoints.content}/files/upload`, { arg: { path: `${path}/${MARKER}`, mode: 'overwrite', mute: true }, data: Buffer.from(`${APP_NAME}\n`) });

    async function metadata(path) {
        try {
            return await rpc('files/get_metadata', { path });
        } catch (error) {
            if (notFound(error)) return null;
            throw error;
        }
    }

    // The app's folder: by its id, else by its marker, else at the top under its name, else a new one there
    async function appFolder() {
        if (!tokens) throw signInRequired();
        const known = tokens.folderId && await metadata(tokens.folderId);
        if (known && known['.tag'] === 'folder') return remember(known);

        // Search lags briefly behind new files, so the default place is checked as well
        const found = await rpc('files/search_v2', { query: MARKER, options: { filename_only: true, file_status: 'active', max_results: 100 } });
        const marker = (found.matches || []).map(match => match.metadata.metadata || match.metadata)
            .filter(entry => entry.name === MARKER).sort((a, b) => a.path_lower.length - b.path_lower.length)[0];
        const marked = marker && await metadata(parentOf(marker.path_lower));
        if (marked && marked['.tag'] === 'folder') return remember(marked);

        let folder = await metadata(`/${APP_NAME}`);
        if (!folder || folder['.tag'] !== 'folder') folder = (await rpc('files/create_folder_v2', { path: `/${APP_NAME}`, autorename: true })).metadata;
        await markHere(folder.path_display);
        return remember(folder);
    }

    async function list() {
        const folder = await appFolder();
        const prefix = folder.lower + '/';
        const listed = [];
        for (let batch = await rpc('files/list_folder', { path: folder.lower, recursive: true, limit: 2000 }); ;) {
            for (const entry of batch.entries || []) {
                if (!entry.path_lower.startsWith(prefix)) continue;
                const key = entry.path_display.slice(prefix.length);
                if (key === MARKER) continue;
                if (entry['.tag'] === 'folder') listed.push({ key, folder: true });
                else if (entry['.tag'] === 'file') listed.push({ key, size: entry.size, modified: Date.parse(entry.server_modified) || 0, version: entry.content_hash || entry.rev });
            }
            if (!batch.has_more) break;
            batch = await rpc('files/list_folder/continue', { cursor: batch.cursor });
        }
        return listed;
    }

    const at = (key) => `${tokens.folder.lower}/${key}`;

    async function putSmall(key, data, signal) {
        const meta = await (await call(`${endpoints.content}/files/upload`, { arg: { path: at(key), mode: 'overwrite', mute: true }, data, signal })).json();
        return { version: meta.content_hash || meta.rev };
    }

    // Upload session: the file appears once finished
    async function putLarge(key, size, read, onProgress, signal) {
        const { session_id: session } = await (await call(`${endpoints.content}/files/upload_session/start`, { arg: { close: false }, data: Buffer.alloc(0), signal })).json();
        let offset = 0;
        for (let failures = 0; offset < size;) {
            const length = Math.min(CHUNK, size - offset);
            try {
                await call(`${endpoints.content}/files/upload_session/append_v2`, { arg: { cursor: { session_id: session, offset }, close: false }, data: await read(offset, length), signal });
                onProgress(length);
                offset += length;
                failures = 0;
            } catch (error) {
                if (signal && signal.aborted) throw error;
                // Out of step, e.g. after a lost answer: carry on from where Dropbox is
                const correct = error.error && error.error['.tag'] === 'incorrect_offset' ? Number(error.error.correct_offset) : null;
                if (correct !== null) {
                    onProgress(Math.max(0, correct - offset));
                    offset = correct;
                    continue;
                }
                if (error.status || ++failures > RETRIES) throw error;
                await sleep(Math.min(30000, 500 * 2 ** failures));
            }
        }
        const meta = await (await call(`${endpoints.content}/files/upload_session/finish`, {
            arg: { cursor: { session_id: session, offset: size }, commit: { path: at(key), mode: 'overwrite', mute: true } },
            data: Buffer.alloc(0),
            signal,
        })).json();
        return { version: meta.content_hash || meta.rev };
    }

    return {
        // Only an interactive check opens the browser
        async check({ interactive = false } = {}) {
            if (!client.id) throw new Error(i18next.t('cloud.storage_unavailable', { storage: i18next.t('cloud.storage_dropbox') }));

            if (!tokens || !tokens.refresh) {
                if (!interactive) throw signInRequired();
                tokens = await signIn();
                store.save(tokens);
            }
            await appFolder();
            if (!tokens.account) {
                const account = await rpc('users/get_current_account');
                tokens = { ...tokens, account: account.email || (account.name || {}).display_name || '' };
                store.save(tokens);
            }
            return { account: tokens.account };
        },

        where() {
            if (!tokens || !tokens.folder) return null;
            const { name, parents, path } = tokens.folder;
            return { name, parents, url: `https://www.dropbox.com/home${path.split('/').map(encodeURIComponent).join('/')}` };
        },

        // Moves the app's folder to one chosen in the browser, the root included; a marked folder is switched to instead
        async chooseFolder({ moving = () => { } } = {}) {
            const folder = await appFolder();
            const target = await chooseFolderInBrowser({
                top: i18next.t('cloud.storage_dropbox'),
                note: i18next.t('cloud.folder_moves_into', { name: folder.name }),
                list: async (path) => {
                    const folders = [];
                    let backups = false;
                    for (let batch = await rpc('files/list_folder', { path, limit: 2000 }); ;) {
                        for (const entry of batch.entries || []) {
                            if (entry['.tag'] === 'folder') folders.push({ id: entry.path_lower, name: entry.name, ...(entry.id === tokens.folderId && { app: true }) });
                            else if (entry.name === MARKER) backups = true;
                        }
                        if (!batch.has_more) break;
                        batch = await rpc('files/list_folder/continue', { cursor: batch.cursor });
                    }
                    return { folders, backups };
                },
                make: async (path, name) => {
                    try {
                        const { metadata } = await rpc('files/create_folder_v2', { path: `${path}/${name}`, autorename: false });
                        return { id: metadata.path_lower, name: metadata.name };
                    } catch (error) {
                        if (/^path\/conflict/.test(error.message)) return { error: i18next.t('cloud.folder_name_taken') };
                        if (/^path\/(malformed_path|disallowed_name)/.test(error.message)) return { error: i18next.t('cloud.folder_name_invalid') };
                        throw error;
                    }
                },
            });

            const destination = target === 'root' ? '' : target.toLowerCase();
            // The page refuses these too
            if (destination === folder.lower || destination.startsWith(folder.lower + '/')) throw new Error(i18next.t('cloud.folder_inside_itself'));
            const marker = destination && await metadata(`${destination}/${MARKER}`);
            if (marker && marker['.tag'] === 'file') {
                remember(await metadata(destination));
                return 'switched';
            }
            if (parentOf(folder.lower) === destination) return;
            moving();
            try {
                remember((await rpc('files/move_v2', { from_path: folder.lower, to_path: `${destination}/${folder.name}`, autorename: false })).metadata);
            } catch (error) {
                if (/^to\/conflict/.test(error.message)) throw new Error(i18next.t('cloud.folder_name_taken'));
                throw error;
            }
        },

        async disconnect() {
            const signedIn = tokens && tokens.refresh && await accessToken().catch(() => null);
            tokens = null;
            await store.clear();
            if (signedIn) await request(`${endpoints.api}/auth/token/revoke`, { method: 'POST', headers: { Authorization: `Bearer ${signedIn}` } }).catch(() => { });
        },

        list,

        async read(key) {
            return Buffer.from(await (await call(`${endpoints.content}/files/download`, { arg: { path: at(key) } })).arrayBuffer());
        },

        write(key, data) {
            return putSmall(key, Buffer.from(data));
        },

        async upload(key, filePath, onProgress = () => { }, signal) {
            const file = await fsOriginal.promises.open(filePath, 'r');
            try {
                const { size } = await file.stat();
                const read = async (offset, length) => {
                    const piece = Buffer.alloc(length);
                    await file.read(piece, 0, length, offset);
                    return piece;
                };
                if (size > SIMPLE_LIMIT) return await putLarge(key, size, read, onProgress, signal);

                const sent = await putSmall(key, await read(0, size), signal);
                onProgress(size);
                return sent;
            } finally {
                await file.close();
            }
        },

        async download(key, filePath, onProgress = () => { }, signal) {
            const response = await call(`${endpoints.content}/files/download`, { arg: { path: at(key) }, signal });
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

        // Folders with their contents
        async remove(key) {
            try {
                await rpc('files/delete_v2', { path: at(key) });
            } catch (error) {
                if (!notFound(error)) throw error;
            }
        },
    };
};
