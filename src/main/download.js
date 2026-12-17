const { app } = require('electron');

const crypto = require('crypto');
const dns = require('dns');
const fs = require('fs');
const https = require('https');
const net = require('net');
const path = require('path');

// A route is a server-picked Cloudflare IP (China only), dialled with the link's host for TLS, or "dns".
// Ranged files use several connections, as one connection is the bottleneck from China.

const RANGE_SIZE = 512 * 1024;  // small, so a slow connection delays little
const MAX_CONNECTIONS = 6;
const PINNED_CONNECT_TIMEOUT = 5000;  // a dead IP fails fast
const CONNECT_TIMEOUT = 10000;
const READ_TIMEOUT = 30000;  // also catches connections dropped silently
const ROUTE_FAILURES = 2;  // failures without data before an IP is dropped
const HEADERS = { 'User-Agent': 'GameSaveManager' };
const REGION_PATTERN = /^[A-Z0-9]{1,3}$/;  // province code, e.g. JS

let region;  // last seen province in China


// ======================================================================
// Server-picked routes
// ======================================================================
const edgeRoutesPath = () => path.join(app.getPath('userData'), 'GSM Settings', 'edge_routes.json');

// Up to 3 IPs, only if picked for the link's host
function edgeRoutes(edges, url) {
    if (!edges || !Array.isArray(edges.ips)) return [];
    try {
        if (new URL(url).hostname !== edges.host) return [];
    } catch {
        return [];
    }
    return [...new Set(edges.ips.filter((ip) => ip === 'dns' || net.isIPv4(ip)))].slice(0, 3);
}

// Sent as edgeRegion for province-specific routes
function edgeRegion() {
    if (region === undefined) {
        try {
            const stored = JSON.parse(fs.readFileSync(edgeRoutesPath(), 'utf8')).region;
            region = typeof stored === 'string' && REGION_PATTERN.test(stored) ? stored : null;
        } catch {
            region = null;
        }
    }
    return region;
}

// Province from X-Edge-Seen ("CN;JS;140292"); cleared outside China
function sawEdge(header) {
    const parts = (header || '').split(';');
    if (parts.length !== 3) return;

    const seen = parts[0] === 'CN' && REGION_PATTERN.test(parts[1]) ? parts[1] : null;
    if (seen === edgeRegion()) return;
    region = seen;

    try {
        fs.writeFileSync(edgeRoutesPath(), JSON.stringify({ region }));
    } catch (error) {
        console.error(`Edge routes not saved: ${error.message}`);
    }
}


// ======================================================================
// Download
// ======================================================================
// Ranges ignored or from different file versions: one stream only
class RangesUnusable extends Error { }

function agentFor(host, route) {
    const options = { keepAlive: true, maxSockets: 1 };
    if (route !== 'dns') {
        options.lookup = (hostname, lookupOptions, callback) => {
            if (hostname !== host) return dns.lookup(hostname, lookupOptions, callback);
            if (lookupOptions && lookupOptions.all) return callback(null, [{ address: route, family: 4 }]);
            return callback(null, route, 4);
        };
    }
    return new https.Agent(options);
}

function request(url, route, agent, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, { agent, headers: { ...HEADERS, ...headers } });
        const connectTimeout = route === 'dns' ? CONNECT_TIMEOUT : PINNED_CONNECT_TIMEOUT;
        const timer = setTimeout(() => req.destroy(new Error(`no response within ${connectTimeout / 1000}s`)), connectTimeout);

        req.once('response', (res) => {
            clearTimeout(timer);
            req.setTimeout(READ_TIMEOUT, () => req.destroy(new Error(`no data for ${READ_TIMEOUT / 1000}s`)));
            resolve(res);
        });
        req.once('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
}

function etagOf(res) {
    return (res.headers.etag || '').replace(/^W\//, '');
}

function fileMd5(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('md5');
        fs.createReadStream(filePath)
            .on('data', (chunk) => hash.update(chunk))
            .on('end', () => resolve(hash.digest('hex')))
            .on('error', reject);
    });
}

// Resolves 'unchanged' on a 304 for ifNoneMatch, else 'downloaded'. The normal route is the last resort;
// on failure filePath may hold a partial file.
async function downloadFile({ url, routes = [], filePath, ifNoneMatch, onProgress = () => { } }) {
    const host = new URL(url).hostname;
    const picked = routes.length ? routes : ['dns'];
    const fallback = [...new Set([...picked, 'dns'])];
    const dead = new Set();

    // The first response decides single or ranged
    let first = null;
    let lastError = null;
    for (const route of fallback) {
        const agent = agentFor(host, route);
        try {
            const res = await request(url, route, agent, ifNoneMatch ? { 'If-None-Match': ifNoneMatch } : {});
            if (res.statusCode === 200 || res.statusCode === 304) {
                first = { res, agent };
                break;
            }
            res.resume();
            lastError = new Error(`HTTP ${res.statusCode}`);
        } catch (error) {
            lastError = error;
        }
        agent.destroy();
        if (route !== 'dns') dead.add(route);
        console.log(`Download route ${route} failed (${lastError.message})`);
    }
    if (!first) throw lastError;

    const { res, agent } = first;
    sawEdge(res.headers['x-edge-seen']);
    if (res.statusCode === 304) {
        res.resume();
        agent.destroy();
        return 'unchanged';
    }

    const total = Number(res.headers['content-length']) || 0;
    const servesRanges = res.headers['accept-ranges'] === 'bytes' && !res.headers['content-encoding'];

    if (servesRanges && total >= 2 * RANGE_SIZE) {
        // Ranges are fetched separately; this body is unused
        res.destroy();
        agent.destroy();
        try {
            await downloadRanges({ url, host, picked, fallback, dead, filePath, total, etag: etagOf(res), onProgress });
            return 'downloaded';
        } catch (error) {
            if (!(error instanceof RangesUnusable)) throw error;
            console.log(`Ranges unusable (${error.message}), downloading as one stream`);
        }

        const route = fallback.find((r) => !dead.has(r)) || 'dns';
        const retryAgent = agentFor(host, route);
        try {
            const retry = await request(url, route, retryAgent);
            if (retry.statusCode !== 200) {
                retry.resume();
                throw new Error(`HTTP ${retry.statusCode}`);
            }
            await writeStream(retry, filePath, onProgress);
        } finally {
            retryAgent.destroy();
        }
        return 'downloaded';
    }

    try {
        await writeStream(res, filePath, onProgress);
    } finally {
        agent.destroy();
    }
    return 'downloaded';
}

async function writeStream(res, filePath, onProgress) {
    const total = Number(res.headers['content-length']) || 0;
    const file = await fs.promises.open(filePath, 'w');
    let received = 0;
    try {
        for await (const chunk of res) {
            await file.write(chunk);
            received += chunk.length;
            onProgress(received, total);
        }
    } finally {
        await file.close();
    }

    if (!received) throw new Error('downloaded file is empty');
    if (total && received !== total) throw new Error(`downloaded ${received} of ${total} bytes`);
}

async function downloadRanges({ url, host, picked, fallback, dead, filePath, total, etag, onProgress }) {
    // Connections take ranges from a queue, so a slow one holds nobody up
    const queue = [];
    for (let start = 0; start < total; start += RANGE_SIZE) {
        queue.push({ start, end: Math.min(start + RANGE_SIZE, total) - 1 });
    }
    const rangeCount = queue.length;
    const maxFailures = rangeCount + 10;  // shared, so one bad range cannot retry forever
    const routeFailures = new Map();
    let downloaded = 0;
    let finished = 0;
    let failures = 0;
    let running = 0;
    let fatal = null;
    let lastError = null;

    // Idle connections wait for a failed range to retry
    let waiters = [];
    const settled = () => waiters.splice(0).forEach((wake) => wake());
    const nextSettle = () => new Promise((wake) => waiters.push(wake));

    const file = await fs.promises.open(filePath, 'w');

    async function fetchRange(range, route, agent, progress) {
        const { start, end } = range;
        const res = await request(url, route, agent, { Range: `bytes=${start}-${end}` });
        try {
            if (res.statusCode === 200) throw new RangesUnusable(`got 200 for bytes ${start}-${end}`);
            if (res.statusCode !== 206) throw new Error(`HTTP ${res.statusCode} for bytes ${start}-${end}`);
            // Check the range itself, not just the status
            const contentRange = res.headers['content-range'];
            if (contentRange !== `bytes ${start}-${end}/${total}`) {
                throw new RangesUnusable(`asked for bytes ${start}-${end}/${total}, got '${contentRange}'`);
            }
            // Edges may briefly serve different versions; mixing them would corrupt the file
            if (etag && etagOf(res) && etagOf(res) !== etag) {
                throw new RangesUnusable(`bytes ${start}-${end} came from another version of the file`);
            }

            let position = start;
            for await (const chunk of res) {
                if (position + chunk.length > end + 1) throw new RangesUnusable(`bytes ${start}-${end} overran`);
                await file.write(chunk, 0, chunk.length, position);
                position += chunk.length;
                progress.bytes += chunk.length;
                downloaded += chunk.length;
                onProgress(downloaded, total);
            }
            // A short range would leave a silent hole
            if (position !== end + 1) throw new Error(`bytes ${start}-${end} stopped at ${position}`);
        } catch (error) {
            res.destroy();
            throw error;
        }
    }

    async function connection(route) {
        let agent = agentFor(host, route);
        try {
            while (!fatal) {
                if (dead.has(route)) {
                    route = fallback.find((r) => !dead.has(r) && r !== route) || 'dns';
                    agent.destroy();
                    agent = agentFor(host, route);
                }

                const range = queue.shift();
                if (!range) {
                    if (!running) break;
                    await nextSettle();
                    continue;
                }

                running++;
                const progress = { bytes: 0 };
                try {
                    await fetchRange(range, route, agent, progress);
                    finished++;
                } catch (error) {
                    lastError = error;
                    if (error instanceof RangesUnusable) {
                        fatal = error;
                    } else {
                        // An IP failing before any data is dropped without using up a try
                        if (route === 'dns' || progress.bytes) failures++;
                        if (route !== 'dns' && !progress.bytes) {
                            routeFailures.set(route, (routeFailures.get(route) || 0) + 1);
                            if (routeFailures.get(route) >= ROUTE_FAILURES) dead.add(route);
                        }

                        // Resume from what already arrived
                        range.start += progress.bytes;
                        if (range.start > range.end) {
                            finished++;
                        } else if (failures >= maxFailures) {
                            fatal = error;
                        } else {
                            queue.push(range);
                        }
                        console.log(`Range failed on route ${route} (${failures}/${maxFailures}): ${error.message}`);
                    }
                } finally {
                    running--;
                    settled();
                }
            }
        } finally {
            agent.destroy();
        }
    }

    try {
        // Pre-allocated so ranges write at their own offsets
        await file.truncate(total);
        const connections = Math.min(MAX_CONNECTIONS, rangeCount);
        await Promise.all(Array.from({ length: connections }, (_, i) => connection(picked[i % picked.length])));
    } finally {
        await file.close();
    }

    if (fatal) throw fatal;
    if (finished < rangeCount) throw lastError || new Error('download incomplete');
}

module.exports = { downloadFile, fileMd5, edgeRoutes, edgeRegion };
