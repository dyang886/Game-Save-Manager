const { app } = require('electron');

const crypto = require('crypto');
const fsOriginal = require('original-fs');
const http = require('http');
const https = require('https');
const { isIP } = require('net');
const { pipeline } = require('stream/promises');

const i18next = require('i18next');

const {
    APP_NAME, sleep, signInRequired, tokenStore, chooseFolderInBrowser, isLocal, localLookup, askTrust, serverAgent, NETWORK_ERRORS, textOf,
    segments, pathText, samePath, within,
} = require('./shared');

// Any storage that speaks Amazon S3's API: an endpoint, a bucket, a folder in it and an access key.
// Requests are signed with AWS Signature Version 4; Node's http, as for WebDAV.
const MARKER = 'game-save-manager.marker';
const MiB = 1024 * 1024;
const PART = 8 * MiB;  // every part but the last the same size, as R2 requires
const MAX_PARTS = 10000;
const RETRIES = 3;
const TIMEOUT = 2 * 60 * 1000;
const EMPTY = Buffer.alloc(0);

const store = tokenStore('cloud_s3.dat');

// A certificate trusted while choosing a folder before signing in, so the sign-in does not ask again
let lastTrusted = null;

// Names under .test reach the stand-in server in tests, never in a packaged app
const testLookup = !app.isPackaged && process.env.GSM_TEST_S3
    ? (hostname, options, callback) => (/(^|\.)s3\.test$/.test(hostname)
        ? (options.all ? callback(null, [{ address: '127.0.0.1', family: 4 }]) : callback(null, '127.0.0.1', 4))
        : localLookup(hostname, options, callback))
    : null;

// ======================================================================
// Signing
// ======================================================================
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
// RFC 3986: what encodeURIComponent leaves, less !'()*
const encode = (text) => encodeURIComponent(text).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
const queryText = (query) => Object.entries(query).map(([name, value]) => [encode(name), encode(String(value))])
    .sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : 1) : (a < b ? -1 : 1))).map(([name, value]) => `${name}=${value}`).join('&');
const EMPTY_HASH = sha256(EMPTY);

// The headers given plus the signature over them, the path and the query (sent exactly as signed)
function signedHeaders({ method, host, path, query, headers, payloadHash, region, accessKey, secretKey, now }) {
    const stamp = new Date(now).toISOString().replace(/[-:]|\.\d{3}/g, '');
    const day = stamp.slice(0, 8);
    const all = { ...headers, host, 'x-amz-date': stamp, 'x-amz-content-sha256': payloadHash };
    const lower = Object.fromEntries(Object.entries(all).map(([name, value]) => [name.toLowerCase(), String(value).trim().replace(/\s+/g, ' ')]));
    const names = Object.keys(lower).sort();
    const canonical = [method, path, query, names.map(name => `${name}:${lower[name]}\n`).join(''), names.join(';'), payloadHash].join('\n');
    const scope = `${day}/${region}/s3/aws4_request`;
    const key = ['s3', 'aws4_request'].reduce(hmac, hmac(hmac(`AWS4${secretKey}`, day), region));
    const signature = hmac(key, ['AWS4-HMAC-SHA256', stamp, scope, sha256(canonical)].join('\n')).toString('hex');
    return { ...all, Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` };
}

// ======================================================================
// Answers
// ======================================================================
const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (text) => (text || '').replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, code) => (code[0] !== '#' ? named[code.toLowerCase()]
    : String.fromCodePoint(/^#x/i.test(code) ? parseInt(code.slice(2), 16) : Number(code.slice(1)))));
const tag = (name) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'g');
const first = (text, name) => decode((tag(name).exec(text) || [])[1]);
const all = (text, name) => [...text.matchAll(tag(name))].map(([, inner]) => inner);
// Quotes and the weak marker are not part of the value; Alibaba writes it in capitals
const tagValue = (etag) => (etag ? etag.replace(/^W\//, '').replace(/"/g, '').toLowerCase() : '');

function parseError(text) {
    const error = (/<Error>([\s\S]*)<\/Error>/.exec(text || '') || [])[1];
    if (!error) return {};
    return { code: first(error, 'Code'), message: first(error, 'Message'), region: first(error, 'Region'), endpoint: first(error, 'Endpoint') };
}

function parseListing(text) {
    return {
        objects: all(text, 'Contents').map(entry => ({
            key: first(entry, 'Key'),
            size: Number(first(entry, 'Size')) || 0,
            modified: Date.parse(first(entry, 'LastModified')) || 0,
            etag: tagValue(first(entry, 'ETag')),
        })),
        prefixes: all(text, 'CommonPrefixes').map(entry => first(entry, 'Prefix')),
        more: first(text, 'IsTruncated') === 'true',
        next: first(text, 'NextContinuationToken'),
    };
}

// ======================================================================
// The account
// ======================================================================
function endpointOf(text) {
    const given = String(text || '').trim();
    let url = null;
    try {
        url = new URL(/^[a-z][\w+.-]*:\/\//i.test(given) ? given : `https://${given}`);
    } catch { }
    if (!url || !['http:', 'https:'].includes(url.protocol) || !url.hostname) throw new Error(i18next.t('cloud.s3_endpoint_invalid'));
    return url.origin;
}

// The region in common endpoint names, "auto" for R2; any other is put right from what the service says
function regionOf(host) {
    if (/\.r2\.cloudflarestorage\.com$/.test(host)) return 'auto';
    const named = [
        /^(?:s3|cos)[.-]([a-z]{2}(?:-[a-z0-9]+)+)\./,          // AWS, Backblaze, Wasabi, Qiniu, Tencent
        /(?:^|\.)oss-([a-z]{2}(?:-[a-z0-9]+)+)\.aliyuncs\.com$/,  // Alibaba
        /^([a-z]+\d)\.(?:your-objectstorage|digitaloceanspaces)\.com$/,  // Hetzner, DigitalOcean
    ].map(pattern => (pattern.exec(host) || [])[1]).find(Boolean);
    return named || 'us-east-1';
}

// Virtual-hosted (bucket.host) where a bucket name allows it, as some services require; path style
// (host/bucket) for addresses and names that cannot carry it, and as the fallback
function stylesFor(host, bucket) {
    const bare = host.replace(/^\[|\]$/g, '');
    if (isIP(bare) || bare === 'localhost' || !/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(bucket)) return ['path'];
    return ['virtual', 'path'];
}

const prefixOf = (parts) => (parts.length ? `${parts.join('/')}/` : '');

// ======================================================================
// The connector
// ======================================================================
function s3Connector() {
    // endpoint, region, bucket, accessKey, secretKey, folder (path parts), style, pin, marked, remade
    let account = store.load();
    let saved = Boolean(account);
    let agent = null;
    let skew = 0;  // the server's clock less this computer's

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
        const base = new URL(account.endpoint);
        const secure = base.protocol === 'https:';
        const host = base.hostname.replace(/^\[|\]$/g, '');
        if (!secure && isIP(host) && !isLocal(host)) throw new Error(i18next.t('cloud.http_local_only'));
        agent = agent || serverAgent(secure, host, () => account && account.pin);
        return { base, secure, host };
    }

    // Where a key is: the bucket in the host name or in the path
    function address(key) {
        const { base } = server();
        const virtual = account.style !== 'path';
        const parts = [...(virtual ? [] : [account.bucket]), ...(key === null ? [] : key.split('/'))];
        return { host: virtual ? `${account.bucket}.${base.host}` : base.host, path: `/${parts.map(encode).join('/')}` };
    }

    // One request; key null for the bucket itself, body a Buffer
    function send(method, key, { query = {}, headers = {}, body = EMPTY, signal } = {}) {
        const { base, secure } = server();
        const { host, path } = address(key);
        const search = queryText(query);
        const signed = signedHeaders({
            method, host, path, query: search, headers, payloadHash: body.length ? sha256(body) : EMPTY_HASH,
            region: account.region, accessKey: account.accessKey, secretKey: account.secretKey, now: Date.now() + skew,
        });
        return new Promise((resolve, reject) => {
            const req = (secure ? https : http).request({
                method,
                hostname: host.replace(/:\d+$/, '').replace(/^\[|\]$/g, ''),
                port: base.port || (secure ? 443 : 80),
                path: search ? `${path}?${search}` : path,
                headers: { ...signed, ...((method === 'PUT' || method === 'POST') && { 'Content-Length': body.length }) },
                agent,
                signal,
                ...((testLookup || !secure) && { lookup: testLookup || localLookup }),
            });
            req.setTimeout(TIMEOUT, () => req.destroy(Object.assign(new Error(i18next.t('cloud.server_unreachable', { host: base.hostname })), { code: 'ETIMEDOUT' })));
            req.on('response', resolve);
            req.on('error', reject);
            req.end(body);
        });
    }

    // Retries dropped connections and busy servers, unless once; corrects the clock and the region where
    // the server says what they should be. accept lists the answers expected.
    async function call(method, key, options = {}, accept = [200]) {
        let clockSet = false, regionSet = false;
        for (let attempt = 0; ; attempt++) {
            let res = null, failure = null;
            try {
                res = await send(method, key, options);
            } catch (error) {
                if (error.certificate || (options.signal && options.signal.aborted)) throw error;
                failure = error;
            }
            if (res && accept.includes(res.statusCode)) return res;

            const status = res ? res.statusCode : 0;
            const said = res ? parseError(await textOf(res).catch(() => '')) : {};
            if (said.code === 'RequestTimeTooSkewed' && !clockSet && Date.parse(res.headers.date)) {
                skew = Date.parse(res.headers.date) - Date.now();
                clockSet = true;
                continue;
            }
            const region = said.region || (/expecting '([^']+)'/.exec(said.message || '') || [])[1];
            if (region && region !== account.region && !regionSet) {
                save({ region });
                regionSet = true;
                continue;
            }
            const again = res ? [429, 500, 502, 503, 504].includes(status) : NETWORK_ERRORS.has(failure.code);
            if (again && attempt < (options.once ? 0 : RETRIES)) {
                await sleep(Math.min(30000, (res && Number(res.headers['retry-after']) * 1000) || 500 * 2 ** attempt));
                continue;
            }

            if (failure) {
                if (!NETWORK_ERRORS.has(failure.code)) throw failure;
                throw Object.assign(new Error(i18next.t('cloud.server_unreachable', { host: server().base.hostname })), { code: failure.code });
            }
            const answer = `S3 answered ${said.code || status}${said.message ? `: ${said.message}` : ''}`;
            const plain = { interpolation: { escapeValue: false } };
            if (['InvalidAccessKeyId', 'SignatureDoesNotMatch'].includes(said.code)) throw Object.assign(new Error(i18next.t('cloud.s3_refused')), { status, code: said.code });
            if (said.code === 'NoSuchBucket') throw Object.assign(new Error(i18next.t('cloud.s3_no_bucket', { bucket: account.bucket, ...plain })), { status, code: said.code });
            if (said.code === 'AccessDenied') throw Object.assign(new Error(i18next.t('cloud.s3_denied', { answer, ...plain })), { status, code: said.code });
            // Another endpoint named (AWS with a redirect, Alibaba with a refusal), or a redirect
            const where = said.endpoint ? `${server().base.protocol}//${said.endpoint.replace(new RegExp(`^${account.bucket}\\.`), '')}`
                : status >= 300 && status < 400 && res.headers.location;
            if (where) throw Object.assign(new Error(i18next.t('cloud.server_redirected', { address: where, ...plain })), { status, code: said.code });
            // Still busy after the waits, as when a service limits requests
            if (status === 429 || status === 503) throw Object.assign(new Error(i18next.t('cloud.server_busy', { answer, ...plain })), { status, code: said.code });
            throw Object.assign(new Error(answer), { status, code: said.code });
        }
    }

    // Some operations answer 200 with an error inside
    async function xml(res) {
        const text = await textOf(res);
        const said = parseError(text);
        if (said.code) throw Object.assign(new Error(`S3 answered ${said.code}${said.message ? `: ${said.message}` : ''}`), { code: said.code });
        return text;
    }

    // One page of what is under a prefix; with delimiter, its "folders" too. A marker asks for the page
    // after a name, the older way. 1000 asked for, as Alibaba gives 100 otherwise.
    async function listPage(prefix, { delimiter, max = 1000, token, marker, once } = {}) {
        const query = {
            ...(!marker && { 'list-type': 2 }), prefix, 'max-keys': max, ...(delimiter && { delimiter }),
            ...(token && { 'continuation-token': token }), ...(marker && { marker }),
        };
        const text = await xml(await call('GET', null, { query, once }));
        // A server that took the bucket's host name for its own answers with something else, such as its list of buckets
        const name = first(text, 'Name');
        if (!/<ListBucketResult[\s>]/.test(text) || (name && name !== account.bucket)) {
            throw Object.assign(new Error(`S3 did not answer with a listing of ${account.bucket}`), { code: 'NotAListing' });
        }
        return parseListing(text);
    }

    async function listAll(prefix, delimiter) {
        const objects = [], prefixes = [], tokens = new Set();
        for (let token = null, marker = null; ;) {
            const page = await listPage(prefix, { delimiter, token, marker });
            objects.push(...page.objects);
            prefixes.push(...page.prefixes);
            if (!page.more) return { objects, prefixes };
            if (page.next) {
                if (tokens.has(page.next)) throw new Error('S3 continued a listing from where it already was');
                tokens.add(page.next);
                token = page.next;
            } else {
                // Paged without a token, as DigitalOcean does: on from the last name
                const last = [...page.objects.map(object => object.key), ...page.prefixes].sort().pop();
                if (!last || last === marker) throw new Error('S3 continued a listing from where it already was');
                [token, marker] = [null, last];
            }
        }
    }

    // Anything under the prefix but the folder's own placeholder
    const isEmpty = async (prefix) => !(await listPage(prefix, { max: 2 })).objects.some(object => object.key !== prefix);
    // Asked by listing rather than HEAD, whose refusals come without the service's reason
    const exists = async (key) => (await listPage(key, { max: 1 })).objects.some(object => object.key === key);

    const keyOf = (key) => `${prefixOf(account.folder)}${key}`;
    const contentHeaders = (body) => ({ 'Content-Type': 'application/octet-stream', 'Content-MD5': crypto.createHash('md5').update(body).digest('base64') });

    async function putObject(objectKey, body, signal) {
        const res = await call('PUT', objectKey, { body, headers: contentHeaders(body), signal });
        res.resume();
        return tagValue(res.headers.etag);
    }

    // In parts of one size, so a lost connection costs a part; called off at the service on any failure
    async function multipart(objectKey, size, read, onProgress, signal) {
        const part = Math.max(PART, Math.ceil(size / MAX_PARTS / MiB) * MiB);
        const started = await xml(await call('POST', objectKey, { query: { uploads: '' }, headers: { 'Content-Type': 'application/octet-stream' }, signal }));
        const uploadId = first(started, 'UploadId');
        if (!uploadId) throw new Error('S3 started an upload without naming it');
        try {
            const tags = [];
            for (let number = 1, offset = 0; offset < size; number++, offset += part) {
                if (signal) signal.throwIfAborted();
                const body = await read(offset, Math.min(part, size - offset));
                const res = await call('PUT', objectKey, { query: { partNumber: number, uploadId }, body, headers: { 'Content-MD5': contentHeaders(body)['Content-MD5'] }, signal });
                res.resume();
                tags.push(res.headers.etag);
                onProgress(body.length);
            }
            const list = tags.map((etag, index) => `<Part><PartNumber>${index + 1}</PartNumber><ETag>${etag}</ETag></Part>`).join('');
            const done = await xml(await call('POST', objectKey, {
                query: { uploadId },
                body: Buffer.from(`<CompleteMultipartUpload>${list}</CompleteMultipartUpload>`),
                headers: { 'Content-Type': 'application/xml' },
                signal,
            }));
            return tagValue(first(done, 'ETag'));
        } catch (error) {
            await call('DELETE', objectKey, { query: { uploadId } }, [200, 204, 404]).then(res => res.resume(), () => { });
            throw error;
        }
    }

    async function put(key, size, read, onProgress = () => { }, signal) {
        if (size > PART) return { version: await multipart(keyOf(key), size, read, onProgress, signal) || null };
        const version = await putObject(keyOf(key), await read(0, size), signal);
        onProgress(size);
        return { version: version || null };
    }

    async function deleteObject(objectKey) {
        (await call('DELETE', objectKey, {}, [200, 204, 404])).resume();
    }

    // S3 has no rename: copied, and the copy checked, before anything is deleted
    async function copyObject(from, to) {
        const res = await call('PUT', to, { headers: { 'x-amz-copy-source': `/${account.bucket}/${from.split('/').map(encode).join('/')}` } });
        await xml(res);
    }

    // The backups folder: marked when not yet; a mark gone with everything else means it was moved or deleted
    async function appFolder() {
        const prefix = prefixOf(account.folder);
        if (await exists(prefix + MARKER)) {
            if (!account.marked) save({ marked: true });
            return;
        }
        if (account.marked && await isEmpty(prefix)) save({ remade: true });
        await putObject(prefix + MARKER, Buffer.from(`${APP_NAME}\n`));
        save({ marked: true });
    }

    // The first request of something the user started: finds how the bucket is addressed, tried once
    // so a wrong address fails soon; asks about a certificate Windows does not trust
    async function reach() {
        const probe = () => listPage(prefixOf(account.folder), { max: 1, once: true });
        let firstError = null;
        for (const style of stylesFor(server().host, account.bucket)) {
            account.style = style;
            try {
                try {
                    await probe();
                } catch (error) {
                    if (!error.certificate) throw error;
                    if (!await askTrust(server().host, error.certificate, Boolean(account.pin))) throw Object.assign(new Error(i18next.t('cloud.certificate_not_trusted')), { final: true });
                    account.pin = error.certificate;
                    lastTrusted = { endpoint: account.endpoint, pin: error.certificate };
                    await probe();
                }
                return;
            } catch (error) {
                // The same in either style
                if (error.final || error.code === 'InvalidAccessKeyId' || error.code === 'SignatureDoesNotMatch' || (error.status >= 300 && error.status < 400)) throw error;
                firstError = firstError || error;
            }
        }
        throw firstError;
    }

    // The folder page over the bucket's "folders": the parts of object names before a slash
    const browser = (note, current = null) => ({
        top: account.bucket,
        note,
        list: async (id) => {
            const parts = segments(id);
            const { objects, prefixes } = await listAll(prefixOf(parts), '/');
            return {
                folders: prefixes.map(prefix => prefix.slice(prefixOf(parts).length).replace(/\/$/, '')).filter(Boolean).map(name => ({
                    id: pathText([...parts, name]),
                    name,
                    ...(current && samePath([...parts, name], current) && { app: true }),
                })),
                backups: parts.length > 0 && objects.some(object => object.key === prefixOf(parts) + MARKER),
            };
        },
        // Nothing is stored: S3 has no folders, and the empty "name/" object consoles make is a file on servers
        // kept on disk (rclone). The folder is there once something is moved into it.
        make: async (id, name) => {
            const parts = [...segments(id), name];
            if ((await listPage(prefixOf(parts), { max: 1 })).objects.length) return { error: i18next.t('cloud.folder_name_taken') };
            return { id: pathText(parts), name };
        },
    });
    const chosenParts = (id) => (id === 'root' ? [] : segments(id));

    function newAccount(details) {
        const endpoint = endpointOf(details.endpoint);
        const bucket = String(details.bucket || '').trim();
        if (!bucket || /[\s/\\]/.test(bucket)) throw new Error(i18next.t('cloud.s3_bucket_required'));
        saved = false;  // stored once connected
        return {
            endpoint,
            region: String(details.region || '').trim() || regionOf(new URL(endpoint).hostname),
            bucket,
            accessKey: String(details.accessKey || '').trim(),
            secretKey: String(details.secretKey || '').trim(),
            folder: segments(details.folder),
            style: null,
            pin: lastTrusted && lastTrusted.endpoint === endpoint ? lastTrusted.pin : null,
        };
    }

    // Copied object by object, the marker last so the new folder only counts once complete; nothing is
    // deleted until every copy is there, and the copies go if one fails
    async function moveFolder(from, to, moving) {
        if (!await isEmpty(prefixOf(to))) throw new Error(i18next.t('cloud.folder_name_taken'));
        const source = prefixOf(from);
        const { objects } = await listAll(source);
        const ordered = [...objects.filter(object => object.key !== source + MARKER), ...objects.filter(object => object.key === source + MARKER)];
        const copied = [];
        try {
            for (const object of ordered) {
                moving(copied.length, ordered.length);
                const target = prefixOf(to) + object.key.slice(source.length);
                await copyObject(object.key, target);
                copied.push(target);
            }
        } catch (error) {
            for (const key of copied) await deleteObject(key).catch(() => { });
            throw new Error(i18next.t('cloud.move_refused', { error: error.message }));
        }
        // The marker first, so what a failed delete leaves is not a backups folder
        for (const object of [...ordered].reverse()) await deleteObject(object.key).catch(() => { });
    }

    async function list() {
        await appFolder();
        const prefix = prefixOf(account.folder);
        const { objects } = await listAll(prefix);
        const folders = new Set(), files = [];
        for (const object of objects) {
            const key = object.key.slice(prefix.length);
            if (!key || key === MARKER) continue;
            const parts = key.split('/');
            for (let depth = 1; depth < parts.length; depth++) folders.add(parts.slice(0, depth).join('/'));
            // A folder's own placeholder
            if (!key.endsWith('/')) files.push({ key, size: object.size, modified: object.modified, version: object.etag || `${object.size}-${object.modified}` });
        }
        return [...[...folders].map(key => ({ key, folder: true })), ...files];
    }

    return {
        // Signs in with the form's details; the folder is used if it is a backups folder or empty
        async check({ details } = {}) {
            if (details) {
                account = newAccount(details);
                if (!account.folder.length) throw new Error(i18next.t('cloud.folder_required'));
                await reach();
                const prefix = prefixOf(account.folder);
                if (!await isEmpty(prefix) && !await exists(prefix + MARKER)) throw new Error(i18next.t('cloud.folder_in_use'));
                // Written even where it is, as a wrong endpoint can allow reading but not writing (Wasabi)
                await putObject(prefix + MARKER, Buffer.from(`${APP_NAME}\n`));
                account.marked = true;
            }
            if (!account) throw signInRequired();
            await appFolder();
            if (details) {
                saved = true;
                store.save(account);
            }
            return { account: `${server().base.host}/${account.bucket}` };
        },

        where() {
            if (!account) return null;
            return { name: account.folder[account.folder.length - 1], parents: [account.bucket, ...account.folder.slice(0, -1)], url: null };
        },

        notice: () => (account && account.remade ? { key: 'cloud.folder_remade', folder: `${account.bucket}${pathText(account.folder)}` } : null),
        dismissNotice: () => account && save({ remade: false }),

        // Moves the folder into one chosen in the browser; a backups folder is switched to instead
        async chooseFolder({ moving = () => { } } = {}) {
            const current = account.folder;
            const target = chosenParts(await chooseFolderInBrowser(browser(i18next.t('cloud.folder_moves_into', { name: current[current.length - 1] }), current)));

            // The page refuses these too
            if (within(target, current)) throw new Error(i18next.t('cloud.folder_inside_itself'));
            if (target.length && await exists(prefixOf(target) + MARKER)) {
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
                const backups = chosen.length > 0 && await exists(prefixOf(chosen) + MARKER);
                return pathText(backups ? chosen : [...chosen, APP_NAME]);
            } finally {
                closeConnections();
            }
        },

        // The account stays stored, to fill in the sign-in form
        async disconnect() {
            account = null;
            saved = false;
            closeConnections();
        },

        list,

        async read(key) {
            const res = await call('GET', keyOf(key));
            const pieces = [];
            for await (const piece of res) pieces.push(piece);
            return Buffer.concat(pieces);
        },

        write(key, data) {
            const buffer = Buffer.from(data);
            return put(key, buffer.length, async (offset, length) => buffer.subarray(offset, offset + length));
        },

        async upload(key, filePath, onProgress, signal) {
            const file = await fsOriginal.promises.open(filePath, 'r');
            try {
                const { size } = await file.stat();
                return await put(key, size, async (offset, length) => {
                    const piece = Buffer.alloc(length);
                    await file.read(piece, 0, length, offset);
                    return piece;
                }, onProgress, signal);
            } finally {
                await file.close();
            }
        },

        async download(key, filePath, onProgress = () => { }, signal) {
            const res = await call('GET', keyOf(key), { signal });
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

        // A folder is everything named under it; a file only where nothing is
        async remove(key) {
            const { objects } = await listAll(`${keyOf(key)}/`);
            for (const object of objects) await deleteObject(object.key);
            if (!objects.length) await deleteObject(keyOf(key));
        },
    };
}

// Looking at the bucket's folders before signing in saves nothing
s3Connector.browse = (details) => s3Connector().browse(details);

// The sign-in form as it last connected, the region empty where the endpoint gives it
s3Connector.lastDetails = () => {
    const account = store.load();
    if (!account) return null;
    const { endpoint, region, bucket, accessKey, secretKey, folder } = account;
    return { endpoint, region: region === regionOf(new URL(endpoint).hostname) ? '' : region, bucket, accessKey, secretKey, folder: pathText(folder) };
};
s3Connector.forgetDetails = () => store.clear();

module.exports = s3Connector;
