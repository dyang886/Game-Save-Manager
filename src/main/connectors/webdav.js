const { dialog } = require('electron');

const dns = require('dns');
const fsOriginal = require('original-fs');
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const { pipeline } = require('stream/promises');

const i18next = require('i18next');

const { getMainWin, mapConcurrent } = require('../global');
const { APP_NAME, sleep, signInRequired, tokenStore, chooseFolderInBrowser } = require('./shared');

// Any server that speaks WebDAV (RFC 4918), signed in with a username and password.
// Node's http rather than Electron's fetch, which holds a whole upload in memory.
const MARKER = 'game-save-manager.marker';
const RETRIES = 3;
const TIMEOUT = 2 * 60 * 1000;
const PROPFIND = Buffer.from('<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop>'
    + '<d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getetag/></d:prop></d:propfind>');
// What a server answers to a move it will not make
const REFUSED = [400, 403, 404, 405, 409];
const NETWORK_ERRORS = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ENOTFOUND']);

const store = tokenStore('cloud_webdav.dat');

// A certificate trusted while choosing a folder before signing in, so the sign-in does not ask again
let lastTrusted = null;

// ======================================================================
// The server
// ======================================================================
function serverAddress(text) {
    const given = String(text || '').trim();
    let url = null;
    try {
        url = new URL(/^[a-z][\w+.-]*:\/\//i.test(given) ? given : `https://${given}`);
    } catch { }
    if (!url || !['http:', 'https:'].includes(url.protocol) || !url.hostname) throw new Error(i18next.t('cloud.webdav_address_invalid'));
    url.username = url.password = url.search = url.hash = '';
    if (!url.pathname.endsWith('/')) url.pathname += '/';
    return url;
}

// Plain http only on the local network, or a private one such as Tailscale's 100.64.0.0/10 (which encrypts itself),
// so the password never crosses the internet unencrypted
function isLocal(address) {
    if (net.isIPv4(address)) {
        const [a, b] = address.split('.').map(Number);
        return a === 10 || a === 127 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 169 && b === 254)
            || (a === 100 && b >= 64 && b < 128);
    }
    const lower = address.toLowerCase();
    if (lower.startsWith('::ffff:') && net.isIPv4(lower.slice(7))) return isLocal(lower.slice(7));
    return lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower);
}

// Checked on every connection, so a name later pointed elsewhere is refused too
function localLookup(hostname, options, callback) {
    dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
        if (!error && !addresses.every(({ address }) => isLocal(address))) error = new Error(i18next.t('cloud.webdav_http_local_only'));
        if (error) return callback(error);
        options.all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family);
    });
}

// Folder paths as their parts; page ids are paths with a leading slash, as 'root' means the top
const segments = (path) => String(path || '').split(/[\\/]/).map(part => part.trim()).filter(Boolean);
const pathText = (parts) => `/${parts.join('/')}`;
const samePath = (a, b) => a.length === b.length && a.every((part, i) => part === b[i]);
const within = (parts, folder) => parts.length >= folder.length && folder.every((part, i) => part === parts[i]);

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

// Each entry of a multistatus answer, with the properties the server found
function parseMultistatus(xml) {
    const tag = (name) => `<(?:[\\w.-]+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}>`;
    const value = (text, name) => (new RegExp(tag(name), 'i').exec(text) || [])[1];
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    const decode = (text) => (text || '').replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, code) => (code[0] !== '#' ? named[code.toLowerCase()]
        : String.fromCodePoint(/^#x/i.test(code) ? parseInt(code.slice(2), 16) : Number(code.slice(1))))).trim();

    return [...xml.matchAll(new RegExp(tag('response'), 'gi'))].map(([, entry]) => {
        const found = [...entry.matchAll(new RegExp(tag('propstat'), 'gi'))]
            .filter(([, propstat]) => /\s2\d\d\s/.test(value(propstat, 'status') || ''))
            .map(([, propstat]) => propstat).join('');
        return {
            href: decode(value(entry, 'href')),
            folder: /<(?:[\w.-]+:)?collection\b/i.test(value(found, 'resourcetype') || ''),
            size: Number(value(found, 'getcontentlength')) || 0,
            modified: Date.parse(decode(value(found, 'getlastmodified'))) || 0,
            etag: decode(value(found, 'getetag')),
        };
    });
}

// Weak and strong forms of one tag compare equal
const tagValue = (etag) => (etag ? etag.replace(/^W\//, '').replace(/"/g, '') : '');

// Counts a file sent again from the start
function rewind(body) {
    if (body && body.sent) {
        body.onProgress(-body.sent);
        body.sent = 0;
    }
}

// ======================================================================
// The connector
// ======================================================================
function webdavConnector() {
    // url, username, password, folder (path parts under url), pin (the certificate trusted), marked, remade
    let account = store.load();
    let saved = Boolean(account);
    let agent = null;
    let known = new Set();  // folders inside the backups folder, as last listed or made

    const save = (changes) => {
        account = { ...account, ...changes };
        if (saved) store.save(account);
    };
    const closeConnections = () => {
        if (agent) agent.destroy();
        agent = null;
    };

    function server() {
        if (!account) throw signInRequired();
        const base = serverAddress(account.url);
        const secure = base.protocol === 'https:';
        const host = base.hostname.replace(/^\[|\]$/g, '');
        if (!secure && net.isIP(host) && !isLocal(host)) throw new Error(i18next.t('cloud.webdav_http_local_only'));

        if (!agent) {
            agent = new (secure ? https : http).Agent({ keepAlive: true, maxSockets: 6 });
            // Nothing is sent before the certificate is accepted
            if (secure) agent.createConnection = (options, done) => {
                const socket = tls.connect({ ...options, ca: trustedAuthorities(), rejectUnauthorized: false });
                socket.once('error', done);
                socket.once('secureConnect', () => {
                    socket.removeListener('error', done);
                    const { fingerprint256 } = socket.getPeerCertificate();
                    if (socket.authorized || (account && account.pin && fingerprint256 === account.pin)) return done(null, socket);
                    socket.destroy();
                    done(Object.assign(new Error(i18next.t(account && account.pin ? 'cloud.certificate_changed' : 'cloud.certificate_untrusted', { host })), { certificate: fingerprint256 }));
                });
            };
        }
        return { base, secure, host };
    }

    const urlOf = (parts, folder = false) => new URL(parts.map(encodeURIComponent).join('/') + (folder && parts.length ? '/' : ''), server().base);
    const keyParts = (key) => [...account.folder, ...key.split('/')];

    // One request; body is a Buffer, or { path, size, onProgress } for a file
    function send(method, target, { headers = {}, body, signal } = {}) {
        const { secure, host } = server();
        const signedIn = Boolean(account.username || account.password);
        return new Promise((resolve, reject) => {
            const file = body && body.path ? body : null;
            const req = (secure ? https : http).request(target, {
                method,
                agent,
                signal,
                headers: {
                    ...(signedIn && { Authorization: `Basic ${Buffer.from(`${account.username}:${account.password}`).toString('base64')}` }),
                    ...(body && { 'Content-Length': file ? file.size : body.length }),
                    ...headers,
                },
                ...(!secure && { lookup: localLookup }),
            });
            req.setTimeout(TIMEOUT, () => req.destroy(Object.assign(new Error(i18next.t('cloud.webdav_unreachable', { host })), { code: 'ETIMEDOUT' })));
            req.on('response', resolve);
            req.on('error', reject);
            if (!file) return req.end(body);

            const source = fsOriginal.createReadStream(file.path);
            source.on('data', (chunk) => {
                file.sent = (file.sent || 0) + chunk.length;
                file.onProgress(chunk.length);
            });
            source.on('error', error => req.destroy(error));
            req.on('close', () => source.destroy());
            source.pipe(req);
        });
    }

    const textOf = async (res) => {
        let text = '';
        res.setEncoding('utf8');
        for await (const chunk of res) text += chunk;
        return text;
    };

    // Retries dropped connections and busy servers, unless once; accept lists the answers expected
    async function call(method, target, options = {}, accept = [200]) {
        for (let attempt = 0; ; attempt++) {
            let res = null, failure = null;
            try {
                res = await send(method, target, options);
            } catch (error) {
                if (error.certificate || (options.signal && options.signal.aborted)) throw error;
                failure = error;
            }
            if (res && accept.includes(res.statusCode)) return res;

            const status = res ? res.statusCode : 0;
            const text = res ? await textOf(res).catch(() => '') : '';
            const again = res ? [429, 502, 503, 504].includes(status) : NETWORK_ERRORS.has(failure.code);
            if (again && attempt < (options.once ? 0 : RETRIES)) {
                rewind(options.body);
                await sleep(Math.min(30000, (res && Number(res.headers['retry-after']) * 1000) || 500 * 2 ** attempt));
                continue;
            }

            if (failure) throw NETWORK_ERRORS.has(failure.code) ? new Error(i18next.t('cloud.webdav_unreachable', { host: server().host })) : failure;
            if (status === 401) throw new Error(i18next.t('cloud.webdav_refused'));
            if (status === 507) throw Object.assign(new Error(i18next.t('cloud.webdav_full')), { status });
            const said = (/<(?:[\w.-]+:)?message\b[^>]*>([^<]+)</i.exec(text) || [])[1];
            const answer = `WebDAV answered ${status}${said ? `: ${said.trim()}` : ''}`;
            // Still busy after the waits, as when a server limits requests
            if (status === 429 || status === 503) throw Object.assign(new Error(i18next.t('cloud.webdav_busy', { answer, interpolation: { escapeValue: false } })), { status });
            throw Object.assign(new Error(answer), { status, location: res.headers.location });
        }
    }

    // The entries a PROPFIND finds, with their paths as parts; null when the target is missing
    // A long listing may come in pages, each naming the next in a Link header (Nutstore: 750 entries a page)
    async function propfind(target, depth, once = false) {
        const entries = new Map();
        const visited = new Set();
        for (let page = target.href; page; visited.add(page)) {
            const res = await call('PROPFIND', page, { headers: { Depth: depth, 'Content-Type': 'application/xml; charset=utf-8' }, body: PROPFIND, once }, [207, 404, 409]);
            if (res.statusCode !== 207) {
                res.resume();
                if (!visited.size) return null;
                throw new Error(`WebDAV answered ${res.statusCode} to the next page of a listing`);
            }
            for (const entry of parseMultistatus(await textOf(res))) {
                const parts = new URL(entry.href, page).pathname.split('/').filter(Boolean).map((part) => {
                    try {
                        return decodeURIComponent(part);
                    } catch {
                        return part;
                    }
                });
                entries.set(parts.join('/'), { ...entry, parts, name: parts[parts.length - 1] || '', version: tagValue(entry.etag) || `${entry.modified}-${entry.size}` });
            }
            page = nextPage(res.headers.link, page);
            if (page && visited.has(page)) throw new Error('WebDAV named the same page of a listing twice');
        }
        return [...entries.values()];
    }

    // Followed only on the same server, so the sign-in goes nowhere else
    function nextPage(link, page) {
        const next = [...String(link || '').matchAll(/<([^>]*)>([^,]*)/g)].find(([, , params]) => /;\s*rel\s*=\s*"?([^";]*\s)?next[\s";]/i.test(`${params};`));
        if (!next) return null;
        const address = new URL(next[1], page);
        if (address.origin !== server().base.origin) throw new Error('WebDAV continued a listing on another server');
        return address.href;
    }

    // A folder's direct contents, or null when it is missing. The folder is the shortest path in the
    // answer, as the server may spell the address differently.
    async function contents(parts) {
        const entries = await propfind(urlOf(parts, true), '1');
        if (!entries) return null;
        const top = Math.min(...entries.map(entry => entry.parts.length));
        return entries.filter(entry => entry.parts.length === top + 1);
    }

    async function entry(target, once) {
        const entries = await propfind(target, '0', once);
        return entries && entries.length ? entries[0] : null;
    }

    async function makeFolders(parts) {
        for (let depth = 1; depth <= parts.length; depth++) {
            // 405: already there
            (await call('MKCOL', urlOf(parts.slice(0, depth), true), {}, [201, 405])).resume();
        }
    }

    const isMarked = (found) => (found || []).some(item => item.name === MARKER && !item.folder);

    async function put(key, body, signal) {
        const target = urlOf(keyParts(key));
        // Folders on the way first, so a large file is not sent only to be refused
        const above = key.split('/').slice(0, -1);
        for (let depth = 1; depth <= above.length; depth++) {
            const folder = above.slice(0, depth).join('/');
            if (known.has(folder)) continue;
            (await call('MKCOL', urlOf(keyParts(folder), true), {}, [201, 405])).resume();
            known.add(folder);
        }
        let res;
        try {
            res = await call('PUT', target, { body, signal }, [200, 201, 204]);
        } catch (error) {
            // A folder on the way is missing
            if (error.status !== 409 && error.status !== 404) throw error;
            rewind(body);
            await makeFolders(keyParts(key).slice(0, -1));
            res = await call('PUT', target, { body, signal }, [200, 201, 204]);
        }
        res.resume();
        const version = tagValue(res.headers.etag) || ((await entry(target)) || {}).version;
        return { version: version || null };
    }

    const mark = async () => {
        await put(MARKER, Buffer.from(`${APP_NAME}\n`));
        save({ marked: true });
    };

    // The backups folder at its path: made again when missing, marked when not yet
    async function appFolder() {
        let found = await contents(account.folder);
        if (!found) {
            known = new Set();
            await makeFolders(account.folder);
            // Moved or deleted on the server: the settings say so
            if (account.marked) save({ remade: true });
            found = [];
        }
        if (!isMarked(found)) await mark();
        else if (!account.marked) save({ marked: true });
        return found;
    }

    // The first request of something the user started, tried once so a wrong address fails soon;
    // asks about a certificate Windows does not trust
    async function reach() {
        const found = async () => {
            let top = null;
            try {
                top = await entry(urlOf([], true), true);
            } catch (error) {
                // Sent on elsewhere, as from http to https or to a moved path: say where
                if (error.location && error.status >= 300 && error.status < 400) {
                    throw new Error(i18next.t('cloud.webdav_redirected', { address: new URL(error.location, urlOf([], true)).href, interpolation: { escapeValue: false } }));
                }
                if (!error.status || error.status === 507) throw error;
            }
            if (!top || !top.folder) throw new Error(i18next.t('cloud.webdav_not_found'));
        };
        try {
            await found();
        } catch (error) {
            if (!error.certificate) throw error;
            if (!await askTrust(server().host, error.certificate, Boolean(account.pin))) throw new Error(i18next.t('cloud.certificate_not_trusted'));
            save({ pin: error.certificate });
            lastTrusted = { origin: server().base.origin, pin: error.certificate };
            await found();
        }
    }

    // The folder page over the server's folders
    const browser = (note, current = null) => ({
        top: server().host,
        note,
        list: async (id) => {
            const parts = segments(id);
            const found = await contents(parts) || [];
            return {
                folders: found.filter(item => item.folder).map(({ name }) => ({
                    id: pathText([...parts, name]),
                    name,
                    ...(current && samePath([...parts, name], current) && { app: true }),
                })),
                backups: parts.length > 0 && isMarked(found),
            };
        },
        make: async (id, name) => {
            const parts = [...segments(id), name];
            // Asked first: servers answer a name already there with 405, or with 201 as rclone does
            if (await entry(urlOf(parts, true))) return { error: i18next.t('cloud.folder_name_taken') };
            const res = await call('MKCOL', urlOf(parts, true), {}, [201, 405, 400]);
            res.resume();
            if (res.statusCode === 405) return { error: i18next.t('cloud.folder_name_taken') };
            if (res.statusCode === 400) return { error: i18next.t('cloud.folder_name_invalid') };
            return { id: pathText(parts), name };
        },
    });
    const chosenParts = (id) => (id === 'root' ? [] : segments(id));

    function newAccount(details) {
        const { origin, href } = serverAddress(details.url);
        return {
            url: href,
            username: String(details.username || ''),
            password: String(details.password || ''),
            folder: segments(details.folder),
            pin: lastTrusted && lastTrusted.origin === origin ? lastTrusted.pin : null,
        };
    }

    // Servers differ on folder addresses here: nginx wants the slash on both, others refuse it on the destination
    async function move(from, to, folder = true) {
        let first = null;
        for (const [source, destination] of folder ? [[true, true], [true, false], [false, false]] : [[false, false]]) {
            try {
                (await call('MOVE', urlOf(from, source), { headers: { Destination: urlOf(to, destination).href, Overwrite: 'F' } }, [201, 204])).resume();
                return;
            } catch (error) {
                if (error.status === 412) throw new Error(i18next.t('cloud.folder_name_taken'));
                if (!REFUSED.includes(error.status)) throw error;
                first = first || error;
            }
        }
        throw first;
    }

    // Where the server will not move the folder itself (Nutstore moves nothing at its top level, nor up to it),
    // its contents go one by one into a folder made there, the marker last, and all go back if one cannot
    async function moveFolder(from, to, moving) {
        const there = await contents(to);
        if (there && there.length) throw new Error(i18next.t('cloud.folder_name_taken'));
        let refused = null;
        if (!there) {
            try {
                moving();
                return await move(from, to);
            } catch (error) {
                if (!REFUSED.includes(error.status)) throw error;
                refused = error;
            }
        }

        const items = await contents(from) || [];
        const moved = [];
        try {
            if (!there) (await call('MKCOL', urlOf(to, true), {}, [201])).resume();
            for (const item of [...items.filter(item => item.name !== MARKER), ...items.filter(item => item.name === MARKER)]) {
                moving(moved.length, items.length);
                await move([...from, item.name], [...to, item.name], item.folder);
                moved.push(item);
            }
        } catch (error) {
            for (const item of moved.reverse()) await move([...to, item.name], [...from, item.name], item.folder).catch(() => { });
            if (!there) await call('DELETE', urlOf(to, true), {}, [200, 204, ...REFUSED]).then(res => res.resume(), () => { });
            throw new Error(i18next.t('cloud.webdav_move_refused', { error: (refused || error).message }));
        }
        // Only if nothing is left, in case a listing was cut short; a server may also keep it (Nutstore's top level)
        const left = await contents(from);
        if (left && !left.length) (await call('DELETE', urlOf(from, true), {}, [200, 204, ...REFUSED])).resume();
    }

    async function list() {
        const listed = [];
        known = new Set();
        let level = [['', await appFolder()]];
        for (let depth = 0; level.length && depth < 8; depth++) {
            const next = [];
            for (const [key, found] of level) {
                for (const item of found) {
                    const child = key ? `${key}/${item.name}` : item.name;
                    if (child === MARKER) continue;
                    if (item.folder) {
                        known.add(child);
                        listed.push({ key: child, folder: true });
                        next.push(child);
                    } else {
                        listed.push({ key: child, size: item.size, modified: item.modified, version: item.version });
                    }
                }
            }
            level = await mapConcurrent(next, async key => [key, await contents(keyParts(key)) || []], 4);
        }
        return listed;
    }

    return {
        // Signs in with the form's details; the folder at its path is made, or used if it is a backups folder or empty
        async check({ details } = {}) {
            if (details) {
                account = newAccount(details);
                if (!account.folder.length) throw new Error(i18next.t('cloud.webdav_folder_required'));
                await reach();
                const found = await contents(account.folder);
                if (found && found.length && !isMarked(found)) throw new Error(i18next.t('cloud.webdav_folder_in_use'));
                saved = true;
                store.save(account);
            }
            if (!account) throw signInRequired();
            await appFolder();
            const { host } = server();
            return { account: account.username ? `${account.username}@${host}` : host };
        },

        where() {
            if (!account) return null;
            return { name: account.folder[account.folder.length - 1], parents: account.folder.slice(0, -1), url: null };
        },

        notice: () => (account && account.remade ? { key: 'cloud.folder_remade', folder: pathText(account.folder) } : null),
        dismissNotice: () => account && save({ remade: false }),

        // Moves the folder into one chosen in the browser; a backups folder is switched to instead
        async chooseFolder({ moving = () => { } } = {}) {
            await reach();
            const current = account.folder;
            const target = chosenParts(await chooseFolderInBrowser(browser(i18next.t('cloud.folder_moves_into', { name: current[current.length - 1] }), current)));

            // The page refuses these too
            if (within(target, current)) throw new Error(i18next.t('cloud.folder_inside_itself'));
            known = new Set();
            if (target.length && isMarked(await contents(target))) {
                save({ folder: target, marked: true, remade: false });
                return 'switched';
            }
            if (samePath(target, current.slice(0, -1))) return;

            const moved = [...target, current[current.length - 1]];
            await moveFolder(current, moved, moving);
            save({ folder: moved, remade: false });
        },

        // For the sign-in form: a backups folder chosen in the browser, or a new one's path inside the folder chosen
        async browse(details) {
            account = newAccount(details);
            try {
                await reach();
                const chosen = chosenParts(await chooseFolderInBrowser(browser(i18next.t('cloud.folder_made_in', { name: APP_NAME }))));
                const backups = chosen.length > 0 && isMarked(await contents(chosen));
                return pathText(backups ? chosen : [...chosen, APP_NAME]);
            } finally {
                closeConnections();
            }
        },

        async disconnect() {
            account = null;
            closeConnections();
            await store.clear();
        },

        list,

        async read(key) {
            const res = await call('GET', urlOf(keyParts(key)));
            const pieces = [];
            for await (const piece of res) pieces.push(piece);
            return Buffer.concat(pieces);
        },

        write(key, data) {
            return put(key, Buffer.from(data));
        },

        async upload(key, filePath, onProgress = () => { }, signal) {
            const { size } = await fsOriginal.promises.stat(filePath);
            return put(key, { path: filePath, size, onProgress }, signal);
        },

        async download(key, filePath, onProgress = () => { }, signal) {
            const res = await call('GET', urlOf(keyParts(key)), { signal });
            await pipeline(
                res,
                async function* (source) {
                    for await (const chunk of source) {
                        onProgress(chunk.length);
                        yield chunk;
                    }
                },
                fsOriginal.createWriteStream(filePath),
                { signal });
        },

        // Folders with their contents; some servers want a folder addressed with its slash
        async remove(key) {
            for (const folder of [...known]) if (folder === key || folder.startsWith(`${key}/`)) known.delete(folder);
            const res = await call('DELETE', urlOf(keyParts(key)), {}, [200, 204, 404, 409, 301, 302, 307, 308]);
            res.resume();
            if (res.statusCode >= 300 && res.statusCode !== 404) (await call('DELETE', urlOf(keyParts(key), true), {}, [200, 204, 404])).resume();
        },
    };
}

// Looking at the server's folders before signing in saves nothing
webdavConnector.browse = (details) => webdavConnector().browse(details);

module.exports = webdavConnector;
