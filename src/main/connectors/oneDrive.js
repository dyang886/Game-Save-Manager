const { app, shell } = require('electron');

const fsOriginal = require('original-fs');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const i18next = require('i18next');

const { ONEDRIVE_CLIENT_ID = '' } = require('../secret_config');
const { request, sleep, signInRequired, tokenStore, pkce, browserTrip, HTML, page } = require('./shared');
const { readSvg } = require('../global');

// A public client: no secret
const client = { id: ONEDRIVE_CLIENT_ID };

// Files.ReadWrite, as the app-folder scope loses access once the folder leaves "Apps"
const SCOPE = 'Files.ReadWrite offline_access openid profile';
const SIMPLE_LIMIT = 4 * 1024 * 1024;  // single-request upload limit
const FRAGMENT = 10 * 1024 * 1024;     // a multiple of 320 KiB
const RETRIES = 5;

// Registered for personal accounts only
const endpoints = {
    auth: 'https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize',
    token: 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token',
    api: 'https://graph.microsoft.com/v1.0',
};

// A stand-in server for tests, never in a packaged app
if (!app.isPackaged && process.env.GSM_TEST_ONEDRIVE) {
    const server = process.env.GSM_TEST_ONEDRIVE;
    Object.assign(endpoints, { auth: `${server}/authorize`, token: `${server}/token`, api: `${server}/v1.0` });
    client.id = 'test-client';
}

const store = tokenStore('cloud_onedrive.dat');
const form = { 'Content-Type': 'application/x-www-form-urlencoded' };

const root = () => `${endpoints.api}/me/drive/special/approot`;
const at = (key) => `${root()}:/${key.split('/').map(encodeURIComponent).join('/')}:`;

// ======================================================================
// Sign-in
// ======================================================================
async function tokenRequest(parameters) {
    const response = await request(endpoints.token, {
        method: 'POST',
        headers: form,
        body: new URLSearchParams({ client_id: client.id, ...parameters }).toString(),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
        // Revoked or expired
        if (body.error === 'invalid_grant' || body.error === 'interaction_required') throw signInRequired();
        // The first line, before the trace ids
        throw new Error(String(body.error_description || body.error || `Microsoft sign-in failed (${response.status})`).split(/\r?\n/)[0]);
    }
    return body;
}

// Display only; the id token is not verified
function accountOf(idToken) {
    try {
        const claims = JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString());
        return claims.preferred_username || claims.email || claims.name || '';
    } catch {
        return '';
    }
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
        // Microsoft accepts any port on localhost
        redirectUri = `http://localhost:${port}`;
        shell.openExternal(`${endpoints.auth}?${new URLSearchParams({
            client_id: client.id,
            redirect_uri: redirectUri,
            response_type: 'code',
            response_mode: 'query',
            scope: SCOPE,
            state,
            code_challenge: challenge,
            code_challenge_method: 'S256',
            prompt: 'select_account',
        })}`);
    });

    const granted = await tokenRequest({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri });
    return {
        refresh: granted.refresh_token,
        access: granted.access_token,
        expires: Date.now() + granted.expires_in * 1000,
        account: accountOf(granted.id_token),
        scope: SCOPE,
    };
}

// Folder browser page; listings come from this machine, so the token never reaches the browser
function folderPage(secret) {
    const settings = {
        secret,
        top: i18next.t('cloud.storage_oneDrive'),
        title: i18next.t('cloud.picker_title'),
        choose: i18next.t('cloud.folder_choose_this'),
        cancel: i18next.t('cloud.cancel'),
        empty: i18next.t('cloud.no_folders_here'),
        failed: i18next.t('cloud.folders_failed'),
        inside: i18next.t('cloud.folder_inside_itself'),
        picked: i18next.t('cloud.folder_picked'),
        none: i18next.t('cloud.no_folder_chosen'),
        close: i18next.t('cloud.close_tab'),
    };
    const folderIcon = readSvg('folder') && `data:image/svg+xml,${encodeURIComponent(readSvg('folder'))}`;
    return page({
        state: 'working',
        title: settings.title,
        body: `<style>
    main:not([data-state="choosing"]) .choosing { display: none; }
    .choosing { margin-top: 1rem; text-align: left; }
    .choosing button { border: 0; background: none; color: inherit; font: inherit; cursor: pointer; }
    #trail { display: flex; flex-wrap: wrap; gap: .15rem .35rem; margin-bottom: .6rem; font-size: .95rem; }
    #trail button { padding: 0; color: var(--working); }
    #trail button:last-child { color: var(--text); font-weight: 600; cursor: default; }
    #trail button + button::before { content: "\\203A"; margin-right: .35rem; color: var(--quiet); font-weight: 400; }
    #folders { height: min(18rem, 45vh); overflow-y: auto; border: 1px solid var(--line); border-radius: .5rem; }
    #folders.loading { opacity: .5; pointer-events: none; }
    #folders button { position: relative; display: block; width: 100%; padding: .6rem .75rem .6rem 2.6rem; border-bottom: 1px solid var(--line); text-align: left; overflow-wrap: anywhere; }
    #folders button:hover { background: var(--page); }
    ${folderIcon && `#folders button::before { content: ""; position: absolute; left: .8rem; top: 50%; width: 1.2rem; height: 1.2rem; transform: translateY(-50%);
        background: var(--working); -webkit-mask: url("${folderIcon}") center / contain no-repeat; mask: url("${folderIcon}") center / contain no-repeat; }`}
    #folders span { display: block; padding: 1rem; color: var(--quiet); text-align: center; }
    .choosing footer { display: flex; justify-content: flex-end; gap: .5rem; margin-top: 1rem; }
    .choosing footer button { padding: .55rem 1rem; border-radius: .5rem; font-weight: 600; }
    #cancel { color: var(--quiet); }
    #cancel:hover { background: var(--page); }
    #choose { background: var(--working); color: #fff; }
    #choose:disabled { opacity: .5; cursor: default; }
</style>
<section class="choosing">
    <nav id="trail"></nav>
    <div id="folders"></div>
    <footer><button type="button" id="cancel"></button><button type="button" id="choose"></button></footer>
</section>`,
        script: `const settings = ${JSON.stringify(settings).replace(/</g, '\\u003c')};
const list = document.getElementById('folders'), crumbs = document.getElementById('trail'), choose = document.getElementById('choose'), cancel = document.getElementById('cancel');
const button = (text, act) => Object.assign(document.createElement('button'), { type: 'button', textContent: text, onclick: act });
const note = (text) => Object.assign(document.createElement('span'), { textContent: text });
const finish = (answer, state, title) => { fetch('/' + settings.secret + '/done?' + new URLSearchParams(answer)); show(state, title, settings.close); };
let trail = [];

async function open(path) {
    list.classList.add('loading');
    const response = await fetch('/' + settings.secret + '/folders?id=' + encodeURIComponent(path[path.length - 1].id)).catch(() => null);
    const folders = response && response.ok ? await response.json() : null;
    trail = path;
    // Not into itself or anything inside it
    const inside = trail.some(folder => folder.app);
    crumbs.replaceChildren(...trail.map((folder, depth) => button(folder.name, () => depth < trail.length - 1 && open(trail.slice(0, depth + 1)))));
    list.replaceChildren(...(!folders ? [note(settings.failed)] : folders.length === 0 ? [note(settings.empty)]
        : folders.map(folder => button(folder.name, () => open([...trail, folder])))));
    list.classList.remove('loading');
    list.scrollTop = 0;
    choose.disabled = !folders || inside;
    show('choosing', settings.title, inside ? settings.inside : '');
}

cancel.textContent = settings.cancel;
cancel.onclick = () => finish({ error: 'none' }, 'stopped', settings.none);
choose.textContent = settings.choose;
choose.onclick = () => finish({ id: trail[trail.length - 1].id || 'root' }, 'done', settings.picked);
open([{ id: '', name: settings.top }]);`,
    });
}

// ======================================================================
// The connector
// ======================================================================
module.exports = function oneDriveConnector() {
    let tokens = store.load();

    // One renewal at a time: each one replaces the refresh token
    let renewing = null;
    async function renew() {
        const renewed = await tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refresh });
        if (!tokens) return;  // disconnected meanwhile
        tokens = { ...tokens, refresh: renewed.refresh_token || tokens.refresh, access: renewed.access_token, expires: Date.now() + renewed.expires_in * 1000 };
        store.save(tokens);
    }

    async function accessToken() {
        // Sign-ins from before Files.ReadWrite
        if (tokens && tokens.scope !== SCOPE) throw signInRequired();
        if (tokens && tokens.refresh && (!tokens.access || Date.now() > tokens.expires - 60000)) {
            renewing = renewing || renew().finally(() => { renewing = null; });
            await renewing;
        }
        if (!tokens || !tokens.refresh) throw signInRequired();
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
                if (tokens) tokens.access = null;  // revoked early: renew once
                continue;
            }
            if ((response.status !== 429 && response.status < 500) || attempt >= RETRIES) {
                let message = `OneDrive answered ${response.status}`;
                try {
                    message = JSON.parse(body).error.message || message;
                } catch { }
                throw Object.assign(new Error(message), { status: response.status });
            }
            const wait = Number(response.headers.get('retry-after')) * 1000;
            await sleep(Math.min(30000, wait || 500 * 2 ** attempt));
        }
    }

    const json = async (url, options, accept) => (await call(url, options, accept)).json();
    // The content hash where OneDrive gives one
    const versionOf = (item) => {
        const hashes = (item.file || {}).hashes || {};
        return hashes.quickXorHash || hashes.sha256Hash || hashes.sha1Hash || item.cTag || item.eTag;
    };
    const FIELDS = '$select=id,name,size,cTag,eTag,lastModifiedDateTime,parentReference,folder,file,deleted';
    const listed = (item, key) => (item.folder
        ? { key, folder: true }
        : { key, size: Number(item.size) || 0, modified: Date.parse(item.lastModifiedDateTime) || 0, version: versionOf(item) });

    // Content comes from another host that rejects the Authorization header, which Electron's fetch keeps
    // across redirects, so fetch the item's own download URL instead
    async function content(key, signal) {
        const address = (await json(at(key).slice(0, -1), { signal }))['@microsoft.graph.downloadUrl'];
        if (!address) throw new Error(`${key} is not a file in OneDrive`);
        const response = await request(address, { signal });
        if (!response.ok) throw new Error(`OneDrive answered ${response.status} to a download`);
        return response;
    }

    // Created under "Apps" on first use and found wherever it is moved or renamed
    async function appFolder() {
        const item = await json(`${root()}?$select=id,name,webUrl,parentReference`);
        const above = decodeURIComponent(((item.parentReference || {}).path || '').split(':').slice(1).join(':').split('/').pop());
        const shown = { name: item.name, parent: above || null, url: item.webUrl };
        if (tokens && JSON.stringify(shown) !== JSON.stringify(tokens.folder)) {
            tokens = { ...tokens, folder: shown };
            store.save(tokens);
        }
        return item;
    }

    // Delta lists everything flat, by parent id
    async function list() {
        const top = (await appFolder()).id;
        const items = new Map();
        try {
            for (let next = `${root()}/delta?${FIELDS}`; next;) {
                const batch = await json(next);
                // The last mention of an item wins
                for (const item of batch.value || []) item.deleted ? items.delete(item.id) : items.set(item.id, item);
                next = batch['@odata.nextLink'];
            }
        } catch (error) {
            if (![400, 403, 405, 501].includes(error.status)) throw error;
            return walk('');  // delta refused: walk the tree
        }

        const parentOf = (item) => (item.parentReference || {}).id;
        const keyOf = (item) => {
            const names = [];
            for (let current = item; current && current.id !== top && names.length < 20; current = items.get(parentOf(current))) {
                names.unshift(current.name);
                if (parentOf(current) === top) return names.join('/');
            }
            return null;
        };
        return [...items.values()].map(item => [item, keyOf(item)]).filter(([, key]) => key).map(([item, key]) => listed(item, key));
    }

    async function walk(folder) {
        const found = [];
        for (let next = `${folder ? at(folder) : root()}/children?${FIELDS}&$top=200`; next;) {
            const batch = await json(next);
            for (const item of batch.value || []) {
                const key = folder ? `${folder}/${item.name}` : item.name;
                found.push(listed(item, key));
                if (item.folder) found.push(...await walk(key));
            }
            next = batch['@odata.nextLink'];
        }
        return found;
    }

    // Create missing parent folders and retry
    async function intoFolders(key, send) {
        try {
            return await send();
        } catch (error) {
            if (error.status !== 404 || !key.includes('/')) throw error;
        }

        const parts = key.split('/').slice(0, -1);
        for (let depth = 0; depth < parts.length; depth++) {
            const parent = parts.slice(0, depth).join('/');
            await call(`${parent ? at(parent) : root()}/children`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: parts[depth], folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
            }, [201, 409]);
        }
        return send();
    }

    async function putSmall(key, data, signal) {
        const item = await intoFolders(key, () => json(`${at(key)}/content`,
            { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: data, signal }, [200, 201]));
        return { version: versionOf(item) };
    }

    // Upload session: the file appears once complete, and the upload URL takes no Authorization header
    async function putLarge(key, size, read, onProgress, signal) {
        const { uploadUrl } = await intoFolders(key, () => json(`${at(key)}/createUploadSession`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'replace' } }),
            signal,
        }));

        try {
            for (let sent = 0, failures = 0; ;) {
                if (signal) signal.throwIfAborted();

                const length = Math.min(FRAGMENT, size - sent);
                let response = null, lost = null;
                try {
                    response = await request(uploadUrl, {
                        method: 'PUT',
                        headers: { 'Content-Range': `bytes ${sent}-${sent + length - 1}/${size}` },
                        body: await read(sent, length),
                        signal,
                    });
                    // Out of step (e.g. a lost answer): ask where it stands
                    if (response.status === 416) response = await request(uploadUrl, { signal });
                } catch (error) {
                    if (signal && signal.aborted) throw error;
                    lost = error;  // nothing of a cut-off piece is kept
                }

                const answer = response ? await response.json().catch(() => ({})) : {};
                if (answer.id) {
                    onProgress(size - sent);
                    return { version: versionOf(answer) };
                }

                const expected = Array.isArray(answer.nextExpectedRanges) && answer.nextExpectedRanges[0];
                const reached = expected ? Number(String(expected).split('-')[0]) : sent;
                if (reached > sent) {
                    onProgress(reached - sent);
                    sent = reached;
                    failures = 0;
                    continue;
                }

                const status = response ? response.status : 0;
                if ((status >= 400 && status < 500 && status !== 429) || ++failures > RETRIES) {
                    throw lost || new Error(`OneDrive answered ${status} during an upload`);
                }
                sent = reached;
                await sleep(Math.min(30000, (response && Number(response.headers.get('retry-after')) * 1000) || 500 * 2 ** failures));
            }
        } catch (error) {
            // Cancel the session on any failure
            request(uploadUrl, { method: 'DELETE' }).catch(() => { });
            throw error;
        }
    }

    return {
        // Only an interactive check opens the browser
        async check({ interactive = false } = {}) {
            if (!client.id) throw new Error(i18next.t('cloud.storage_unavailable', { storage: i18next.t('cloud.storage_oneDrive') }));

            if (!tokens || !tokens.refresh) {
                if (!interactive) throw signInRequired();
                tokens = await signIn();
                store.save(tokens);
            }
            await appFolder();
            return { account: tokens.account };
        },

        where() {
            return (tokens && tokens.folder) || null;
        },

        // Moves the app's folder to one chosen in the browser, the root included
        pickerHasTop: true,
        async chooseFolder() {
            const folder = await appFolder();
            const drive = `${endpoints.api}/me/drive`;
            const item = (id) => `${drive}/${id === 'root' ? 'root' : `items/${encodeURIComponent(id)}`}`;

            // A secret path, so only the opened tab finds the page
            const secret = pkce().state;
            const target = await browserTrip(async (url, res, resolve, reject) => {
                if (url.pathname === `/${secret}`) {
                    res.writeHead(200, HTML).end(folderPage(secret));
                } else if (url.pathname === `/${secret}/folders`) {
                    try {
                        const found = [];
                        for (let next = `${item(url.searchParams.get('id') || 'root')}/children?$select=id,name,folder&$top=200`; next;) {
                            const batch = await json(next);
                            found.push(...(batch.value || []).filter(entry => entry.folder)
                                .map(({ id, name }) => ({ id, name, ...(id === folder.id && { app: true }) })));
                            next = batch['@odata.nextLink'];
                        }
                        found.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
                        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(found));
                    } catch {
                        res.writeHead(502).end();
                    }
                } else if (url.pathname === `/${secret}/done`) {
                    res.writeHead(204, { Connection: 'close' }).end();
                    const id = url.searchParams.get('id');
                    id ? resolve(id) : reject(new Error(i18next.t('cloud.no_folder_chosen')));
                } else {
                    res.writeHead(404).end();
                }
            }, port => shell.openExternal(`http://localhost:${port}/${secret}`));

            // The page refuses these too
            let destination = null;
            for (let current = target, depth = 0; current && depth < 64; depth++) {
                const { id, parentReference = {} } = await json(`${item(current)}?$select=id,parentReference`);
                if (id === folder.id) throw new Error(i18next.t('cloud.folder_inside_itself'));
                destination = destination || id;
                current = parentReference.id;
            }
            if ((folder.parentReference || {}).id !== destination) {
                await call(item(folder.id), {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ parentReference: { id: destination } }),
                });
            }
            await appFolder();
        },

        // No revoke endpoint for public clients: forget it locally
        async disconnect() {
            tokens = null;
            await store.clear();
        },

        list,

        async read(key) {
            return Buffer.from(await (await content(key)).arrayBuffer());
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

        // Goes to the recycle bin, folders with their contents
        async remove(key) {
            await call(at(key).slice(0, -1), { method: 'DELETE' }, [204, 404]);
        },
    };
};
