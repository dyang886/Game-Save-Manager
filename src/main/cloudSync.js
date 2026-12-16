const { app } = require('electron');

const fsOriginal = require('original-fs');
const path = require('path');

const {
    getSettings, saveSettings, getStatus, getDevice, backupTime, pruneBackups, mapConcurrent,
    archiveBackup, calculateDirectorySize, readJsonFile, writeJsonFile
} = require('./global');
const { localSaveState } = require('./restore');

// Each connector moves files to one kind of storage; everything else here is the same for all of them
const CONNECTORS = {
    googleDrive: require('./connectors/googleDrive'),
};

const INFO_NAME = 'backup_info.json';
const CUSTOM_ENTRIES = 'custom_entries.json';
const EXCLUSIONS = 'excluded_games.json';
// Markers beside a game's backups: they tell the other devices about a backup the cloud no longer holds
const TOMBSTONE_SUFFIX = '.deleted';
const EDIT_SUFFIX = '.edited';
const MARKER_LIFETIME = 90 * 24 * 60 * 60 * 1000;
const SYNC_INTERVAL = 10 * 60 * 1000;
const SYNC_DELAY = 3000;  // lets a batch of backups finish, so one sync covers them all
const BUSY_DELAY = 5000;
const MTIME_SLACK = 2000;  // some file systems keep file times to 2 s only
const RETRY = { force: true, maxRetries: 5, retryDelay: 100 };

let state;  // what this device remembers between syncs, loaded on first use
let stateWrites = Promise.resolve();
let connector = null;
let listener = () => { };
let syncTimer = null;
let running = null;
let pass = null;  // aborts the pass under way
let rerun = false;
let phase = 'idle';
let lastError = null;
let progress = null;
let offers = [];

// ======================================================================
// State
// ======================================================================
const statePath = () => path.join(app.getPath('userData'), 'GSM Settings', 'cloud_state.json');

// games: per game, the backup this device's save matches; remote: parsed cloud files by version;
// deletions: backups deleted by hand here that the cloud has not heard about yet
function getState() {
    if (!state) {
        try {
            state = JSON.parse(fsOriginal.readFileSync(statePath(), 'utf8'));
        } catch {
            state = {};
        }
        state.games = state.games || {};
        state.remote = state.remote || {};
        state.deletions = state.deletions || [];
        // Each game's latest choice; what this device had excluded before the choice was shared counts as chosen now
        state.exclusions = state.exclusions || Object.fromEntries((getSettings().cloudExcludedGames || [])
            .map(wikiId => [wikiId, { excluded: true, rev: 1, changed: new Date().toISOString() }]));
    }
    return state;
}

function saveState() {
    const snapshot = JSON.stringify(getState());
    stateWrites = stateWrites
        .then(() => fsOriginal.promises.writeFile(statePath(), snapshot))
        .catch(error => console.error(`Could not save cloud state: ${error.message}`));
    return stateWrites;
}

function notify() {
    listener(publicState());
}

function setPhase(newPhase) {
    phase = newPhase;
    notify();
}

function publicState() {
    const settings = getSettings();
    const cloud = getConnector();
    return {
        connector: cloud ? settings.cloudConnector : null,
        // Storage with a place of its own to show and a way to change it
        location: cloud && cloud.where ? cloud.where() : null,
        account: settings.cloudAccount,
        backupsPerGame: settings.cloudBackupsPerGame,
        device: getDevice(),
        phase,
        error: lastError,
        lastSync: getState().lastSync || null,
        progress,
        offers,
    };
}

// ======================================================================
// Connection
// ======================================================================
function getConnector() {
    const settings = getSettings();
    if (!CONNECTORS[settings.cloudConnector]) return null;

    connector = connector || CONNECTORS[settings.cloudConnector]();
    return connector;
}

const isConnected = () => Boolean(getConnector());

// What was learned from another cloud says nothing about this one
function forgetRemote() {
    getState().remote = {};
    state.customEntries = null;
    state.exclusionsSeen = null;
    state.deletions = [];
    state.lastSync = null;
}

async function connect(connectorId) {
    const candidate = CONNECTORS[connectorId]();
    const { account } = await candidate.check({ interactive: true });

    await saveSettings({ cloudConnector: connectorId, cloudAccount: account });
    connector = candidate;
    lastError = null;
    forgetRemote();
    saveState();
    requestSync(0);
}

// Where the storage lets the user choose: the backups already there move along
async function chooseFolder(options) {
    const cloud = getConnector();
    if (!cloud || !cloud.chooseFolder) return;

    await cloud.chooseFolder(options);
    notify();
}

async function disconnect() {
    clearTimeout(syncTimer);
    if (pass) pass.abort();
    const leaving = getConnector();
    if (leaving && leaving.disconnect) {
        await leaving.disconnect().catch(error => console.error(`Could not sign out of the cloud: ${error.message}`));
    }
    await saveSettings({ cloudConnector: null, cloudAccount: '' });
    connector = null;
    offers = [];
    lastError = null;
    forgetRemote();
    saveState();
    setPhase('idle');
}

// ======================================================================
// What this device's saves match
// ======================================================================
// A backup's lineage counts how many backups of each device its save builds on. A backup whose
// counts are all at least this device's includes everything played here; otherwise both sides moved.
function nextLineage(wikiId) {
    const device = getDevice();
    if (!isConnected() || !device) return null;

    const game = getState().games[wikiId] || {};
    const lineage = { ...game.lineage };
    lineage[device.id] = Math.max(lineage[device.id] || 0, game.count || 0) + 1;
    return lineage;
}

const includes = (lineage, other) =>
    Object.entries(other || {}).every(([deviceId, count]) => ((lineage || {})[deviceId] || 0) >= count);

const newestFileTime = (backup) =>
    Math.max(0, ...backup.backup_paths.filter(backupPath => backupPath.type !== 'reg').map(backupPath => backupPath.modified || 0));

function setBase(wikiId, backupId, backup) {
    const device = getDevice();
    const game = getState().games[wikiId] || {};
    state.games[wikiId] = {
        base: backupId,
        lineage: backup.lineage || {},
        modified: newestFileTime(backup),
        // Own numbers are never reused, even after going back to an older save
        count: Math.max(game.count || 0, (device && (backup.lineage || {})[device.id]) || 0),
    };
}

// A backup made here: the save on this device now matches it
function backupMade(wikiId, backupId, backupConfig) {
    if (!isConnected()) return;

    // A copy kept before a restore describes the save that is about to be replaced
    if (!backupConfig.sidelined) {
        setBase(wikiId, backupId, backupConfig);
    } else if (getDevice()) {
        const game = getState().games[wikiId] || {};
        state.games[wikiId] = { ...game, count: Math.max(game.count || 0, (backupConfig.lineage || {})[getDevice().id] || 0) };
    }
    saveState();
    requestSync();
}

// A backup restored here. Going back to an older one on purpose silences the offer of the newest.
async function restored(wikiId, backupId) {
    if (!isConnected()) return;

    const backups = await scanLocal([String(wikiId)]);
    const entry = backups.get(`${wikiId}/${backupId}`);
    if (!entry) return;

    setBase(wikiId, backupId, entry.info);
    const head = newestCurrent(backups).get(String(wikiId));
    if (head && head.backupId !== backupId) {
        state.games[wikiId].dismissed = head.backupId;
    }
    saveState();
    await refreshOffers();
}

// "Keep this device's save": the next backup here counts as newer than the offered one
async function supersede(wikiId) {
    const offer = offers.find(candidate => candidate.wikiId === String(wikiId));
    if (!offer) return;

    const backups = await scanLocal([String(wikiId)]);
    const offered = backups.get(`${wikiId}/${offer.backupId}`);
    const game = getState().games[wikiId] || {};
    const lineage = { ...game.lineage };
    for (const [deviceId, count] of Object.entries((offered && offered.info.lineage) || {})) {
        lineage[deviceId] = Math.max(lineage[deviceId] || 0, count);
    }
    state.games[wikiId] = { ...game, lineage, dismissed: offer.backupId };
    saveState();
    await refreshOffers();
}

async function dismissOffer(wikiId) {
    const offer = offers.find(candidate => candidate.wikiId === String(wikiId));
    if (!offer) return;

    state.games[wikiId] = { ...getState().games[wikiId], dismissed: offer.backupId };
    saveState();
    await refreshOffers();
}

function backupDeleted(wikiId, backupId) {
    // Out of sync, a game's backups are this device's business alone
    if (!isConnected() || excludedGames().has(String(wikiId))) return;

    getState().deletions.push({ id: `${wikiId}/${backupId}`, deleted: new Date().toISOString() });
    saveState();
    requestSync();
}

// ======================================================================
// Local and cloud contents
// ======================================================================
// "wikiId/backupId" -> { info, dir } for every readable backup in the local folder
async function scanLocal(onlyGames) {
    const root = getSettings().backupPath;
    const backups = new Map();
    const directories = async (directory) =>
        (await fsOriginal.promises.readdir(directory, { withFileTypes: true }).catch(() => []))
            .filter(entry => entry.isDirectory()).map(entry => entry.name);

    await mapConcurrent(onlyGames || await directories(root), async (wikiId) => {
        for (const backupId of await directories(path.join(root, wikiId))) {
            const dir = path.join(root, wikiId, backupId);
            const info = await readJsonFile(path.join(dir, INFO_NAME)).catch(() => null);
            if (info && Array.isArray(info.backup_paths)) {
                backups.set(`${wikiId}/${backupId}`, { info, dir });
            }
        }
    });
    return backups;
}

// wikiId -> the newest backup that stands for a current save (copies kept before a restore do not)
function newestCurrent(backups) {
    const heads = new Map();
    for (const [id, { info }] of backups) {
        if (info.sidelined) continue;
        const [wikiId, backupId] = id.split('/');
        const time = backupTime(backupId, info);
        const head = heads.get(wikiId);
        if (!head || time > head.time || (time === head.time && backupId > head.backupId)) {
            heads.set(wikiId, { backupId, info, time });
        }
    }
    return heads;
}

// Lists the cloud once and parses the small files, reusing what an unchanged version gave last time
async function readRemote(cloud, signal) {
    const known = getState().remote;
    const seen = {};
    const backups = new Map();
    const tombstones = new Map();
    const edits = new Map();
    const inCloud = new Set();
    let customEntries = null, exclusionsFile = null;

    const files = (await cloud.list()).filter((file) => {
        const parts = file.key.split('/');
        if (file.key === CUSTOM_ENTRIES) customEntries = file;
        if (file.key === EXCLUSIONS) exclusionsFile = file;
        // A folder counts even when empty: an upload that was stopped leaves just that behind
        if (parts.length > 1 || file.folder) inCloud.add(parts[0]);
        if (file.folder) return false;
        return (parts.length === 3 && parts[2] === INFO_NAME)
            || (parts.length === 2 && (parts[1].endsWith(TOMBSTONE_SUFFIX) || parts[1].endsWith(EDIT_SUFFIX)));
    });

    await mapConcurrent(files, async (file) => {
        if (signal.aborted) return;

        let content;
        try {
            content = known[file.key] && known[file.key].version === file.version
                ? known[file.key].content
                : JSON.parse(await cloud.read(file.key));
        } catch (error) {
            console.error(`Could not read ${file.key} from the cloud: ${error.message}`);
            return;
        }
        seen[file.key] = { version: file.version, content };

        if (file.key.endsWith(TOMBSTONE_SUFFIX)) {
            tombstones.set(file.key.slice(0, -TOMBSTONE_SUFFIX.length),
                { key: file.key, deleted: Date.parse(content.deleted) || file.modified, deviceId: content.deviceId, modified: file.modified });
        } else if (file.key.endsWith(EDIT_SUFFIX)) {
            edits.set(file.key.slice(0, -EDIT_SUFFIX.length), { key: file.key, modified: file.modified, ...content });
        } else if (Array.isArray(content.backup_paths) && content.archive) {
            backups.set(file.key.slice(0, -INFO_NAME.length - 1), { info: content });
        }
    }, 6);

    signal.throwIfAborted();
    state.remote = seen;
    return { backups, tombstones, edits, customEntries, exclusionsFile, inCloud };
}

// ======================================================================
// Planning
// ======================================================================
const metadata = (info) => JSON.stringify([info.updated || '', Boolean(info.is_permanent), info.custom_name || '']);
const edited = (info) => ({ updated: info.updated, is_permanent: Boolean(info.is_permanent), custom_name: info.custom_name || '' });

// Pure: turns both sides' contents into an ordered list of actions.
// A backup is never merged; it exists as a whole on a side or it does not.
function makePlan({ local, remote, tombstones, edits = new Map(), deletions, limit, now = Date.now() }) {
    const removals = [], infos = [], uploads = [], downloads = [], retention = [];
    const ids = new Set([...local.keys(), ...remote.keys()]);
    local = new Map(local);

    // Renamed or unmarked as permanent elsewhere, after which the cloud let the backup go
    for (const [id, edit] of edits) {
        const here = local.get(id);
        if (here && edit.updated > (here.info.updated || '')) {
            infos.push({ type: 'applyEdit', id, edit: edited(edit) });
            local.set(id, { ...here, info: { ...here.info, ...edited(edit) } });
        }
        if (now - edit.modified > MARKER_LIFETIME) {
            removals.push({ type: 'removeRemoteFile', key: edit.key });
        }
    }

    // Deleted by hand here: leave a marker, so the other devices drop their copy too
    for (const deletion of deletions) {
        removals.push({ type: 'tombstone', id: deletion.id, deleted: deletion.deleted });
        ids.delete(deletion.id);
    }

    // Deleted by hand elsewhere
    for (const [id, tombstone] of tombstones) {
        if (deletions.some(deletion => deletion.id === id)) continue;

        const here = local.get(id);
        // Made again after its own device deleted it, in the same minute and so under the same name.
        // Only that device's clock can say so: another device's may be ahead or behind.
        if (here && here.info.device && here.info.device.id === tombstone.deviceId && Date.parse(here.info.created) > tombstone.deleted) {
            removals.push({ type: 'removeRemoteFile', key: tombstone.key });
            continue;
        }
        if (here) removals.push({ type: 'removeLocal', id });
        if (remote.has(id)) removals.push({ type: 'removeRemote', id });
        if (!here && now - tombstone.modified > MARKER_LIFETIME) {
            removals.push({ type: 'removeRemoteFile', key: tombstone.key });
        }
        ids.delete(id);
    }

    const games = new Map();
    for (const id of ids) {
        const [wikiId, backupId] = id.split('/');
        const here = local.get(id), there = remote.get(id);
        const backup = { id, here: Boolean(here), there: Boolean(there), info: (here || there).info };

        if (here && there) {
            const madeHere = here.info.created || '', madeThere = there.info.created || '';
            if (madeHere !== madeThere) {
                // Rewritten by its own device within the same minute: the later one is the backup
                backup.stale = madeHere > madeThere ? 'there' : 'here';
                backup.info = madeHere > madeThere ? here.info : there.info;
            } else if (metadata(here.info) !== metadata(there.info)) {
                // Renamed or marked permanent on one side: the later edit wins on both
                const hereWins = metadata(here.info) > metadata(there.info);
                infos.push({ type: hereWins ? 'uploadInfo' : 'downloadInfo', id });
                backup.info = hereWins ? here.info : there.info;
            }
        }

        backup.time = backupTime(backupId, backup.info);
        games.set(wikiId, [...(games.get(wikiId) || []), backup]);
    }

    for (const backups of games.values()) {
        const newestFirst = (a, b) => b.time - a.time || b.id.localeCompare(a.id);
        const kept = new Set([
            ...backups.filter(backup => backup.info.is_permanent),
            ...backups.filter(backup => !backup.info.is_permanent).sort(newestFirst).slice(0, limit),
        ].map(backup => backup.id));

        for (const backup of backups.sort(newestFirst)) {
            const size = backup.info.backup_size || 0;
            if (!kept.has(backup.id)) {
                // An edit has to outlive the cloud copy, or a device that missed it would upload the old state again
                if (backup.there) retention.push({ type: 'removeRemote', id: backup.id, retention: true, edit: backup.info.updated ? edited(backup.info) : null });
            } else if (!backup.there || backup.stale === 'there') {
                uploads.push({ type: 'upload', id: backup.id, size });
            } else if (!backup.here || backup.stale === 'here') {
                downloads.push({ type: 'download', id: backup.id, size });
            }
        }
    }

    // New saves reach the cloud before anything is fetched, and old cloud copies go last
    return [...removals, ...infos, ...uploads, ...downloads, ...retention];
}

// Pure: a game taken out of sync leaves the cloud, once this device holds every backup the cloud has of it
function leavePlan({ local, remote, tombstones, excluded, inCloud }) {
    const actions = [];
    for (const wikiId of inCloud) {
        if (!excluded.has(wikiId)) continue;

        for (const [id, { info }] of remote) {
            if (id.split('/')[0] === wikiId && !local.has(id) && !tombstones.has(id)) {
                actions.push({ type: 'download', id, size: info.backup_size || 0 });
            }
        }
        actions.push({ type: 'leave', id: wikiId });
    }
    return actions;
}

// ======================================================================
// Carrying a plan out
// ======================================================================
async function writeInfo(dir, info) {
    // Written aside then renamed, as a torn write would cost the backup its only index
    const infoPath = path.join(dir, INFO_NAME);
    await writeJsonFile(`${infoPath}.tmp`, info);
    await fsOriginal.promises.rename(`${infoPath}.tmp`, infoPath);
}

async function uploadBackup(cloud, id, { info, dir }, onProgress, signal) {
    if (!info.archive) {
        await archiveBackup(dir, info);
        if (!info.archive) throw new Error('the backup could not be archived');
        info.backup_size = await calculateDirectorySize(dir);
        await writeInfo(dir, info);
    }

    // The info file goes last: a backup without one does not exist for the other devices yet
    const archive = path.basename(info.archive);
    await cloud.upload(`${id}/${archive}`, path.join(dir, archive), onProgress, signal);
    const uploaded = await cloud.upload(`${id}/${INFO_NAME}`, path.join(dir, INFO_NAME));
    state.remote[`${id}/${INFO_NAME}`] = { version: uploaded.version, content: info };
}

async function downloadBackup(cloud, id, info, onProgress, signal) {
    const dir = path.join(getSettings().backupPath, ...id.split('/'));
    const archive = path.basename(info.archive);

    await fsOriginal.promises.rm(dir, { ...RETRY, recursive: true });
    await fsOriginal.promises.mkdir(dir, { recursive: true });
    try {
        await cloud.download(`${id}/${archive}`, path.join(dir, `${archive}.part`), onProgress, signal);
        await fsOriginal.promises.rename(path.join(dir, `${archive}.part`), path.join(dir, archive));
        await downloadInfo(cloud, id, dir);
    } catch (error) {
        // Half a backup is no backup: nothing may be left that looks like one
        await fsOriginal.promises.rm(dir, { ...RETRY, recursive: true }).catch(() => { });
        throw error;
    }
}

async function downloadInfo(cloud, id, dir) {
    const infoPath = path.join(dir, INFO_NAME);
    await fsOriginal.promises.writeFile(`${infoPath}.tmp`, await cloud.read(`${id}/${INFO_NAME}`));
    await fsOriginal.promises.rename(`${infoPath}.tmp`, infoPath);
}

async function carryOut(cloud, actions, local, remote, signal) {
    const root = getSettings().backupPath;
    const failures = [];
    const failedGames = new Set();
    const changedGames = new Set();
    const transfers = actions.filter(action => action.type === 'upload' || action.type === 'download');

    progress = { done: 0, total: transfers.length, bytes: 0, totalBytes: transfers.reduce((sum, action) => sum + action.size, 0) };
    const onProgress = (bytes) => {
        progress.bytes += bytes;
        notify();
    };

    for (const action of actions) {
        if (signal.aborted) break;
        if (getStatus().migrating) throw new Error('the backup folder is being moved');

        const wikiId = action.id && action.id.split('/')[0];
        try {
            switch (action.type) {
                case 'tombstone':
                    await cloud.write(`${action.id}${TOMBSTONE_SUFFIX}`, JSON.stringify({ deleted: action.deleted, deviceId: (getDevice() || {}).id }));
                    await cloud.remove(action.id);
                    state.deletions = state.deletions.filter(deletion => deletion.id !== action.id);
                    break;
                case 'removeLocal':
                    await fsOriginal.promises.rm(local.get(action.id).dir, { ...RETRY, recursive: true });
                    changedGames.add(wikiId);
                    break;
                case 'removeRemote':
                    // An upload that failed may be the newer backup this one was making room for
                    if (action.retention && failedGames.has(wikiId)) break;
                    if (action.edit) await cloud.write(`${action.id}${EDIT_SUFFIX}`, JSON.stringify(action.edit));
                    await cloud.remove(action.id);
                    break;
                case 'leave':
                    // A backup that could not be fetched first would be gone with the folder
                    if (failedGames.has(wikiId)) break;
                    await cloud.remove(wikiId);
                    for (const key of Object.keys(state.remote)) {
                        if (key.startsWith(`${wikiId}/`)) delete state.remote[key];
                    }
                    break;
                case 'applyEdit': {
                    const { dir } = local.get(action.id);
                    await writeInfo(dir, { ...await readJsonFile(path.join(dir, INFO_NAME)), ...action.edit });
                    changedGames.add(wikiId);
                    break;
                }
                case 'removeRemoteFile':
                    await cloud.remove(action.key);
                    break;
                case 'uploadInfo': {
                    const uploaded = await cloud.upload(`${action.id}/${INFO_NAME}`, path.join(local.get(action.id).dir, INFO_NAME));
                    state.remote[`${action.id}/${INFO_NAME}`] = { version: uploaded.version, content: local.get(action.id).info };
                    break;
                }
                case 'downloadInfo':
                    await downloadInfo(cloud, action.id, local.get(action.id).dir);
                    changedGames.add(wikiId);
                    break;
                case 'upload':
                    await uploadBackup(cloud, action.id, local.get(action.id), onProgress, signal);
                    progress.done++;
                    break;
                case 'download':
                    await downloadBackup(cloud, action.id, remote.get(action.id).info, onProgress, signal);
                    progress.done++;
                    changedGames.add(wikiId);
                    break;
            }
        } catch (error) {
            if (signal.aborted) break;
            console.error(`Cloud sync: ${action.type} ${action.id || action.key} failed: ${error.message}`);
            failures.push(error.message);
            if (wikiId) failedGames.add(wikiId);
        }
        notify();
    }

    // Downloads can push a game past its local limit, exactly as a new backup would
    for (const wikiId of changedGames) {
        await pruneBackups(path.join(root, wikiId)).catch(() => { });
    }

    progress = null;
    return { failures, changed: changedGames.size > 0 };
}

// The custom games list is one small file: whichever side changed since the last sync replaces
// the other, and when both did, the lists are joined
async function syncCustomEntries(cloud, remoteFile) {
    const localPath = path.join(getSettings().backupPath, CUSTOM_ENTRIES);
    const versionOf = async () => {
        const stats = await fsOriginal.promises.stat(localPath).catch(() => null);
        return stats ? `${stats.size}-${Math.round(stats.mtimeMs)}` : null;
    };
    const last = getState().customEntries || {};
    const localVersion = await versionOf();
    const remoteVersion = remoteFile ? remoteFile.version : null;
    const localChanged = localVersion !== (last.local || null);
    const remoteChanged = remoteVersion !== (last.remote || null);
    let changedHere = false;

    if (!localVersion && !remoteVersion) return false;
    if (!localChanged && !remoteChanged) return false;

    let uploadedVersion = remoteVersion;
    if (remoteVersion && (!localVersion || !localChanged)) {
        await fsOriginal.promises.writeFile(localPath, await cloud.read(CUSTOM_ENTRIES));
        changedHere = true;
    } else {
        if (remoteVersion && remoteChanged) {
            const mine = await readJsonFile(localPath);
            const theirs = JSON.parse(await cloud.read(CUSTOM_ENTRIES));
            const known = new Set(mine.map(entry => entry.wiki_page_id));
            const added = theirs.filter(entry => !known.has(entry.wiki_page_id));
            if (added.length > 0) {
                await writeJsonFile(localPath, [...mine, ...added]);
                changedHere = true;
            }
        }
        uploadedVersion = (await cloud.upload(CUSTOM_ENTRIES, localPath)).version;
    }

    state.customEntries = { local: await versionOf(), remote: uploadedVersion };
    return changedHere;
}

// ======================================================================
// Games kept out of the cloud
// ======================================================================
// One choice for all devices: every change carries a revision, the latest wins game by game, and the
// list travels as one small file. settings.cloudExcludedGames is this device's view of it.
const excludedGames = () => new Set(Object.keys(getState().exclusions).filter(wikiId => state.exclusions[wikiId].excluded));
const later = (entry, other) => !other || entry.rev > other.rev || (entry.rev === other.rev && entry.changed > other.changed);

async function applyExclusions() {
    const excluded = excludedGames();
    state.deletions = state.deletions.filter(deletion => !excluded.has(deletion.id.split('/')[0]));
    saveState();

    const list = [...excluded].sort();
    if (JSON.stringify(list) !== JSON.stringify(getSettings().cloudExcludedGames)) {
        await saveSettings('cloudExcludedGames', list);
    }
}

async function setExcluded(wikiIds, excluded) {
    const known = getState().exclusions;
    for (const wikiId of wikiIds.map(String)) {
        const entry = known[wikiId];
        if (Boolean(entry && entry.excluded) === excluded) continue;
        known[wikiId] = { excluded, rev: ((entry && entry.rev) || 0) + 1, changed: new Date().toISOString() };
    }
    await applyExclusions();
    await refreshOffers();
    restartSync();
}

async function syncExclusions(cloud, remoteFile) {
    const mine = getState().exclusions;
    const seen = state.exclusionsSeen;
    let theirs = {};
    if (remoteFile) {
        theirs = seen && seen.version === remoteFile.version
            ? seen.content
            : await cloud.read(EXCLUSIONS).then(JSON.parse).catch(() => ({}));
    }

    let learned = false;
    for (const [wikiId, entry] of Object.entries(theirs)) {
        if (entry && typeof entry.rev === 'number' && later(entry, mine[wikiId])) {
            mine[wikiId] = { excluded: Boolean(entry.excluded), rev: entry.rev, changed: String(entry.changed || '') };
            learned = true;
        }
    }
    if (Object.entries(mine).some(([wikiId, entry]) => later(entry, theirs[wikiId]))) {
        const uploaded = await cloud.write(EXCLUSIONS, JSON.stringify(mine));
        state.exclusionsSeen = { version: uploaded.version, content: JSON.parse(JSON.stringify(mine)) };
    } else if (remoteFile) {
        state.exclusionsSeen = { version: remoteFile.version, content: theirs };
    }

    if (learned) await applyExclusions();
    return learned;
}

// ======================================================================
// Syncing
// ======================================================================
function requestSync(delay = SYNC_DELAY) {
    if (!isConnected()) return;

    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => sync().catch(() => { }), delay);
}

// The pass under way was planned on settings that no longer hold: stop it and plan again
function restartSync() {
    if (!pass) return requestSync(0);

    pass.abort();
    running.catch(() => { }).then(() => requestSync(0));
}

// One pass at a time; a request that arrives during a pass runs another right after it
function sync() {
    if (running) {
        rerun = true;
        return running;
    }

    running = runSync().finally(() => {
        running = null;
        if (rerun) {
            rerun = false;
            requestSync();
        }
    });
    return running;
}

async function runSync() {
    const cloud = getConnector();
    if (!cloud) return;

    // Backups are being written or the whole folder is moving: wait for it to settle
    const busy = getStatus();
    if (busy.backuping || busy.restoring || busy.migrating || busy.importing || busy.exporting) {
        requestSync(BUSY_DELAY);
        return;
    }

    setPhase('syncing');
    pass = new AbortController();
    const { signal } = pass;
    let changed = false;
    try {
        const { backups: remote, tombstones, edits, customEntries, exclusionsFile, inCloud } = await readRemote(cloud, signal);
        const local = await scanLocal();
        changed = await syncCustomEntries(cloud, customEntries);
        changed = await syncExclusions(cloud, exclusionsFile) || changed;
        signal.throwIfAborted();
        const settings = getSettings();

        // A game kept out of sync is left as it is on this device, and leaves the cloud
        const excluded = excludedGames();
        const synced = (map) => new Map([...map].filter(([id]) => !excluded.has(id.split('/')[0])));

        const actions = [
            ...makePlan({
                local: synced(local), remote: synced(remote), tombstones: synced(tombstones), edits: synced(edits),
                deletions: getState().deletions,
                // Never more than the local limit, or a kept backup would be pruned here and fetched again
                limit: Math.max(1, Math.min(Number(settings.cloudBackupsPerGame) || 1, Number(settings.maxBackups) || 1)),
            }),
            ...leavePlan({ local, remote, tombstones, excluded, inCloud }),
        ];
        const result = await carryOut(cloud, actions, local, remote, signal);
        changed = changed || result.changed;

        // A stopped pass says nothing about how sync is doing; the one that follows will
        if (!signal.aborted) {
            lastError = result.failures.length > 0 ? result.failures[0] : null;
            if (!lastError) state.lastSync = Date.now();
        }

    } catch (error) {
        progress = null;
        if (!signal.aborted) {
            console.error(`Cloud sync failed: ${error.stack}`);
            lastError = error.message;
        }
    }

    pass = null;
    saveState();
    await refreshOffers(changed);
    setPhase(lastError ? 'error' : 'idle');
}

// ======================================================================
// Newer saves from other devices
// ======================================================================
// A game is offered when its newest backup comes from another device. "newer" means this device's
// save is already part of it and nothing changed here since; anything else is a conflict to decide.
async function refreshOffers(storeChanged = false) {
    const device = getDevice();
    const found = [];

    if (isConnected() && device) {
        const excluded = excludedGames();
        for (const [wikiId, head] of newestCurrent(await scanLocal())) {
            const game = getState().games[wikiId] || {};
            if (excluded.has(wikiId)) continue;
            if (!head.info.device || head.info.device.id === device.id) continue;
            if (game.base === head.backupId || game.dismissed === head.backupId) continue;

            const save = await localSaveState(head.info);
            if (!save.restorable) continue;

            const unchanged = !save.exists || (Boolean(game.base) && save.modified <= (game.modified || 0) + MTIME_SLACK);
            found.push({
                wikiId,
                backupId: head.backupId,
                title: head.info.title,
                zh_CN: head.info.zh_CN || null,
                device: head.info.device.name,
                created: head.info.created,
                status: unchanged && includes(head.info.lineage, game.lineage) ? 'newer' : 'conflict',
            });
        }
    }

    offers = found;
    listener(publicState(), storeChanged);
}

function start(onChange) {
    listener = onChange;
    setInterval(() => requestSync(0), SYNC_INTERVAL).unref();
    // Offers only need what is already on this device, so they show even when the cloud is unreachable
    refreshOffers().catch(() => { });
    requestSync();
}

module.exports = {
    CONNECTORS,
    start,
    connect,
    cancelConnect: () => CONNECTORS.googleDrive.cancelSignIn(),
    disconnect,
    chooseFolder,
    isConnected,
    sync,
    requestSync,
    restartSync,
    publicState,
    nextLineage,
    backupMade,
    restored,
    supersede,
    refreshOffers,
    dismissOffer,
    backupDeleted,
    setExcluded,
    makePlan,
    leavePlan,
};
