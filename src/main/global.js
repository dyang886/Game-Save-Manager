const { BrowserWindow, Menu, Notification, Tray, app, dialog, ipcMain, nativeImage, shell } = require('electron');

const fs = require('fs');
const fsOriginal = require('original-fs');
const os = require('os');
const path = require('path');
const { exec, execFile, spawn } = require('child_process');

const i18next = require('i18next');
const moment = require('moment');
const semver = require('semver');
const Seven = require('node-7z');
const sevenBin = require('7zip-bin');

const {
    SIGNED_URL_DOWNLOAD_ENDPOINT = '',
    VERSION_CHECKER_ENDPOINT = '',
    CLIENT_API_KEY = '',
    signedGet = () => { throw new Error('Request signing is unavailable in this build'); },
} = require('./secret_config');
const { edgeRoutes, edgeRegion } = require('./download');
const { dismissRowMenu } = require('./menuWindow');

let win;
let aboutWin;
let tray = null;
let isQuitting = false;
let settings;
let writeQueue = Promise.resolve();
let updatingApp = false;

const appVersion = app.getVersion();
const API_TIMEOUT = 15000;  // every API call
// Set by the login item, to tell a startup launch from a manual one
const OPENED_AT_LOGIN_ARG = '--opened-at-login';
let status = {
    backuping: false,
    scanning_full: false,
    restoring: false,
    migrating: false,
    updating_db: false,
    exporting: false,
    importing: false,
    updating_backup: false,
    updating_restore: false
}


// ======================================================================
// Windows and menu
// ======================================================================
// Menu settings
const initializeMenu = () => {
    return [
        {
            label: i18next.t("main.options"),
            submenu: [
                {
                    label: i18next.t("settings.title"),
                    click() {
                        win.webContents.send("open-settings-modal");
                    },
                },
                {
                    label: i18next.t("main.scan_full"),
                    click() {
                        win.webContents.send("scan-full");
                    },
                },
                {
                    label: i18next.t("main.manage_hidden_games"),
                    click() {
                        win.webContents.send("open-hidden-games-modal");
                    },
                },
                {
                    label: i18next.t("about.title"),
                    click() {
                        let about_window_size = [480, 290];
                        if (!aboutWin || aboutWin.isDestroyed()) {
                            aboutWin = new BrowserWindow({
                                width: about_window_size[0],
                                height: about_window_size[1],
                                resizable: false,
                                icon: path.join(__dirname, "../assets/logo.ico"),
                                parent: win,
                                modal: true,
                                webPreferences: {
                                    preload: path.join(__dirname, "../preload/preload.js"),
                                    sandbox: false,
                                },
                            });

                            if (!app.isPackaged) {
                                aboutWin.webContents.openDevTools({ mode: "detach" });
                            }
                            aboutWin.setMenuBarVisibility(false);
                            aboutWin.loadFile(path.join(__dirname, "../renderer/about.html"));

                            aboutWin.on("closed", () => {
                                aboutWin = null;
                            });
                        } else {
                            aboutWin.focus();
                        }
                    },
                },
            ],
        },
        {
            label: i18next.t("main.export"),
            click() {
                win.webContents.send("open-export-modal");
            },
        },
        {
            label: i18next.t("main.import"),
            click() {
                win.webContents.send("open-import-modal", "");
            },
        },
    ];
}

const setAppMenu = () => {
    const menu = Menu.buildFromTemplate(initializeMenu());
    // The page gets no click or blur when this opens
    menu.items[0].submenu.on('menu-will-show', dismissRowMenu);
    Menu.setApplicationMenu(menu);
};

// Main window
const createMainWindow = async () => {
    let main_window_size = [1150, 750];
    updateTray();
    // Only the first window of a startup launch starts in the tray
    const startHidden = !win && Boolean(tray) && process.argv.includes(OPENED_AT_LOGIN_ARG);

    win = new BrowserWindow({
        width: main_window_size[0],
        height: main_window_size[1],
        minWidth: main_window_size[0],
        minHeight: main_window_size[1],
        show: !startHidden,
        icon: path.join(__dirname, "../assets/logo.ico"),
        webPreferences: {
            preload: path.join(__dirname, "../preload/preload.js"),
            sandbox: false,
        },
    });

    if (!app.isPackaged) {
        win.webContents.openDevTools({ mode: "detach" });
    }
    win.loadFile(path.join(__dirname, "../renderer/index.html"));
    setAppMenu();

    // Hide only while the tray exists, so the window can always come back
    win.on("close", (event) => {
        if (tray && !isQuitting) {
            event.preventDefault();
            win.hide();
        }
    });

    // Don't block a Windows shutdown or sign-out
    win.on("session-end", () => {
        isQuitting = true;
    });

    win.on("closed", () => {
        BrowserWindow.getAllWindows().forEach((window) => {
            if (window !== win) {
                window.close();
            }
        });

        if (process.platform !== "darwin") {
            app.quit();
        }
    });
};

function showMainWindow() {
    if (!win || win.isDestroyed()) return;

    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
}

function getTrayIcon() {
    if (process.platform === 'win32') {
        return path.join(__dirname, "../assets/logo.ico");
    }
    return nativeImage.createFromPath(path.join(__dirname, "../assets/logo.png")).resize({ width: 16, height: 16 });
}

// Rebuilt on each call so language changes apply
function updateTray() {
    if (!settings.minimizeToTrayOnClose) {
        tray?.destroy();
        tray = null;
        return;
    }

    if (!tray) {
        tray = new Tray(getTrayIcon());
        tray.on("click", showMainWindow);
    }

    tray.setToolTip(i18next.t("main.title"));
    tray.setContextMenu(Menu.buildFromTemplate([
        { label: i18next.t("tray.show_window"), click: showMainWindow },
        { type: "separator" },
        { label: i18next.t("tray.exit"), click: () => app.quit() },
    ]));
}

// app.quit() comes here first, so the window then closes instead of hiding
app.on("before-quit", () => {
    isQuitting = true;
});


// ======================================================================
// Updates and notifications
// ======================================================================
// '' when missing, as Pro icons are in builds without them
function readSvg(name, { pro = false } = {}) {
    if (!/^[a-z0-9-]+$/.test(String(name))) return '';
    try {
        return pro
            ? fs.readFileSync(path.join(__dirname, '../assets/icons-pro', `${name}.svg`), 'utf8')
            : fs.readFileSync(path.join(__dirname, '../assets/svg', `${name}.svg`), 'utf8');
    } catch {
        return '';
    }
}

function resource_path(resource_name) {
    if (!app.isPackaged) {
        return path.join(__dirname, "../assets_export", resource_name);
    } else {
        return path.join(process.resourcesPath, "assets_export", resource_name);
    }
}

// { url, routes } or null; routes are for China only
async function getSignedDownload(filePathOnS3) {
    if (!SIGNED_URL_DOWNLOAD_ENDPOINT || !CLIENT_API_KEY) {
        console.error("Error: API Gateway endpoint or Client API Key is not configured.");
        return null;
    }

    const params = { 'filePath': filePathOnS3 };
    const region = edgeRegion();
    if (region) {
        params.edgeRegion = region;
    }

    try {
        const response = await signedGet(SIGNED_URL_DOWNLOAD_ENDPOINT, params, API_TIMEOUT);

        const data = response.data;
        const signedUrl = data.signedUrl;
        if (signedUrl) {
            return { url: signedUrl, routes: edgeRoutes(data.edges, signedUrl) };
        } else {
            console.error(`Error: 'signedUrl' not found in response. Response: ${JSON.stringify(data)}`);
            return null;
        }
    } catch (error) {
        console.error(`Error retrieving signed URL: ${error.message}`);
        return null;
    }
}

async function getLatestVersion(appName) {
    if (!VERSION_CHECKER_ENDPOINT || !CLIENT_API_KEY) {
        console.error("Error: API Gateway endpoint or Client API Key is not configured.");
        return null;
    }

    try {
        const response = await signedGet(VERSION_CHECKER_ENDPOINT, { 'appName': appName }, API_TIMEOUT);

        const data = response.data;
        const latestVersion = data.latest_version;
        if (!latestVersion) {
            console.error(`Error: 'latest_version' not found in response. Response: ${JSON.stringify(data)}`);
            return null;
        }

        const normalizedVersion = typeof latestVersion === 'string'
            ? semver.valid(latestVersion.trim())
            : null;

        if (!normalizedVersion) {
            console.error(`Error: Invalid latest version '${latestVersion}' received from server.`);
            return null;
        }

        return normalizedVersion;
    } catch (error) {
        console.error(`Error retrieving latest version: ${error.message}`);
        return null;
    }
}

async function checkAppUpdate() {
    try {
        const latestVersion = await getLatestVersion('GSM');
        const currentVersion = semver.valid(appVersion);

        if (!currentVersion) {
            console.error(`Error: Invalid current app version '${appVersion}'.`);
            return;
        }

        if (latestVersion && semver.gt(latestVersion, currentVersion)) {
            showNotification(
                "app",
                i18next.t('alert.update_available'),
                `${i18next.t('alert.new_version_found', { old_version: appVersion, new_version: latestVersion })}\n` +
                `${i18next.t('alert.new_version_found_text')}`,
                latestVersion
            );
        }

    } catch (error) {
        console.error("Error checking for update:", error.stack);
        showNotification(
            "app",
            i18next.t('alert.update_check_failed'),
            i18next.t('alert.update_check_failed_text')
        );
    }
}

const VERSION_PING_INTERVAL_MS = 60 * 60 * 1000;

let versionPingTimer = null;

function startVersionPing() {
    if (versionPingTimer) {
        return;
    }

    if (!settings.autoAppUpdate) {
        getLatestVersion('GSM').catch(() => { });
    }

    versionPingTimer = setInterval(() => {
        getLatestVersion('GSM').catch(() => { });
    }, VERSION_PING_INTERVAL_MS);

    // Never let the ping alone hold the process open at quit
    versionPingTimer.unref();
}

function stopVersionPing() {
    if (versionPingTimer) {
        clearInterval(versionPingTimer);
        versionPingTimer = null;
    }
}

function showNotification(type, title, body, latest_version = 0) {
    const icon_map = {
        'app': resource_path('logo.png'),
        'info': resource_path('information.png'),
        'warning': resource_path('warning.png'),
        'critical': resource_path('critical.png'),
    }

    if (process.platform === 'win32') {
        const toastXml = `
            <toast launch="gamesavemanager://default-click">
                <visual>
                    <binding template="ToastImageAndText04">
                        <image id="1" src="${icon_map[type]}" placement="appLogoOverride"/>
                        <text id="1">${title}</text>
                        <text id="2">${body}</text>
                    </binding>
                </visual>
                <actions>
                    <action content="${i18next.t("alert.yes")}" activationType="protocol" arguments="gamesavemanager://yes"/>
                    <action content="${i18next.t("alert.no")}" activationType="protocol" arguments="gamesavemanager://no"/>
                </actions>
            </toast>
        `;

        app.setAppUserModelId('com.yyc.game-save-manager');
        const notification = new Notification({
            toastXml: toastXml
        });
        notification.show();

        const handleAction = (event, action) => {
            if (action === 'yes') {
                updateApp(latest_version);
            }
            ipcMain.removeListener('notification-action', handleAction);
        };
        ipcMain.on('notification-action', handleAction);

    } else {
        const notification = new Notification({
            title: title,
            body: body,
            icon: icon_map[type]
        });
        notification.show();
    }
}

async function updateApp(latest_version) {
    if (updatingApp) return;
    updatingApp = true;

    const updaterPath = path.join(path.dirname(app.getPath('exe')), 'Updater.exe');
    const s3Path = `GSM/Game Save Manager Setup ${latest_version}.exe`;

    // Released on every outcome, so a closed updater cannot wedge the app.
    const releaseUpdate = () => {
        updatingApp = false;
        aboutWin?.webContents.send('app-update-ended');
    };

    // The updater cannot sign requests, so it gets a signed URL and its routes
    const download = await getSignedDownload(s3Path);
    if (!download) {
        releaseUpdate();
        win?.webContents.send('show-alert', 'error', i18next.t('alert.app_update_failed'));
        return;
    }

    try {
        const escape = (value) => String(value).replace(/'/g, "''");
        // Routes are IPv4 addresses or "dns", so they need no quoting
        const routesArg = download.routes.length ? ` --routes ${download.routes.join(',')}` : '';
        const argsLine = `--pid ${process.pid} --s3-path "${escape(s3Path)}" --url "${escape(download.url)}"${routesArg}`
            + ` --theme ${escape(settings.theme)} --language ${escape(settings.language)}`;
        const launcher = spawn('powershell.exe', ['-NoProfile', '-Command',
            `Start-Process -FilePath '${escape(updaterPath)}' -ArgumentList '${argsLine}' -Verb RunAs -Wait`
        ], { stdio: 'ignore' });

        launcher.once('close', releaseUpdate);
        launcher.once('error', (error) => {
            console.error('An error occurred while trying to spawn the updater process:', error);
            releaseUpdate();
        });
    } catch (error) {
        console.error('An error occurred while trying to spawn the updater process:', error);
        releaseUpdate();
    }
}


// ======================================================================
// Status and display
// ======================================================================
function updateStatus(statusKey, statusValue) {
    status[statusKey] = statusValue;
}

function getGameDisplayName(gameObj) {
    if (settings.language === "zh_CN") {
        return gameObj.zh_CN || gameObj.title;
    }
    return gameObj.title;
}


// ======================================================================
// Filesystem
// ======================================================================
// Population is I/O bound; past ~16 the disk and registry are saturated and gain nothing
const IO_CONCURRENCY = 16;

// Runs worker over items at most IO_CONCURRENCY at a time, keeping input order.
async function mapConcurrent(items, worker, limit = IO_CONCURRENCY) {
    const results = new Array(items.length);
    let next = 0;

    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const index = next++;
            results[index] = await worker(items[index], index);
        }
    });

    await Promise.all(runners);
    return results;
}

// The one recursive walk: sizing already stats every file, so the newest file time is free
const EMPTY_WALK = { size: 0, modifiedMs: 0 };

async function walkDirectory(directoryPath, ignoreConfig = true) {
    try {
        const stats = await fsOriginal.promises.stat(directoryPath);
        if (!stats.isDirectory()) {
            return { size: stats.size, modifiedMs: stats.mtimeMs };
        }

        const entries = await fsOriginal.promises.readdir(directoryPath, { withFileTypes: true });
        const walked = await Promise.all(entries.map(async (entry) => {
            if (ignoreConfig && entry.name === 'backup_info.json') {
                return EMPTY_WALK;
            }
            const entryPath = path.join(directoryPath, entry.name);
            if (entry.isDirectory()) {
                return walkDirectory(entryPath);
            }
            const fileStats = await fsOriginal.promises.stat(entryPath);
            return { size: fileStats.size, modifiedMs: fileStats.mtimeMs };
        }));

        return walked.reduce((total, entry) => ({
            size: total.size + entry.size,
            modifiedMs: Math.max(total.modifiedMs, entry.modifiedMs),
        }), EMPTY_WALK);

    } catch (error) {
        // A missing path is a normal answer of zero, so callers need no existence check
        if (error.code !== 'ENOENT') {
            console.error(`Error walking ${directoryPath}:`, error);
        }
        return EMPTY_WALK;
    }
}

async function calculateDirectorySize(directoryPath, ignoreConfig = true) {
    return (await walkDirectory(directoryPath, ignoreConfig)).size;
}

// Backup-tree JSON, on original-fs; the trailing newline matches what fs-extra wrote
async function readJsonFile(filePath) {
    return JSON.parse(await fsOriginal.promises.readFile(filePath, 'utf8'));
}

async function writeJsonFile(filePath, data) {
    await fsOriginal.promises.writeFile(filePath, JSON.stringify(data, null, 4) + '\n');
}

// Rounded to the minute, so equal-minute folders tie instead of flapping
async function getLatestModificationTime(directoryPath) {
    const { modifiedMs } = await walkDirectory(directoryPath);
    return moment(modifiedMs).seconds(0).milliseconds(0).toDate();
}

// Async like the copy: it walks the whole save before one is taken
async function ensureWritable(pathToCheck) {
    let stats;
    try {
        stats = await fsOriginal.promises.stat(pathToCheck);
    } catch {
        return;
    }

    if (stats.isDirectory()) {
        const entries = await fsOriginal.promises.readdir(pathToCheck, { withFileTypes: true });
        for (const entry of entries) {
            await ensureWritable(path.join(pathToCheck, entry.name));
        }

    } else if (!(stats.mode & 0o200)) {
        try {
            await fsOriginal.promises.chmod(pathToCheck, 0o666);
        } catch (error) {
            console.error(`Error changing permissions for ${pathToCheck}: ${error.message}`);
        }
    }
}

// A backup's time is the UTC time recorded at creation. The folder name (the maker's local time) is
// only an id, and the fallback for backups from before that field.
function backupTime(folderName, backupConfig) {
    return Date.parse(backupConfig?.created) || moment(folderName, 'YYYY-MM-DD_HH-mm').valueOf() || 0;
}

const formatBackupTime = (time) => moment(time).format('YYYY/MM/DD HH:mm');

async function getNewestBackup(wiki_page_id) {
    const backupDir = path.join(settings.backupPath, wiki_page_id.toString());

    // One readdir answers both "does it exist" and "what type is each entry"
    let backups = [];
    try {
        backups = (await fsOriginal.promises.readdir(backupDir, { withFileTypes: true }))
            .filter(dirent => dirent.isDirectory())
            .map(dirent => dirent.name);
    } catch {
        return i18next.t('main.no_backups');
    }

    if (backups.length === 0) {
        return i18next.t('main.no_backups');
    }

    const times = await Promise.all(backups.map(async backup =>
        backupTime(backup, await readJsonFile(path.join(backupDir, backup, 'backup_info.json')).catch(() => null))));
    return formatBackupTime(Math.max(...times));
}

const sevenZipPath = () => sevenBin.path7za.replace('app.asar', 'app.asar.unpacked');

// Below normal priority, as auto backups run alongside the game
async function run7za(args, cwd) {
    await new Promise((resolve, reject) => {
        const child = execFile(sevenZipPath(), [...args, '-y', '-bso0', '-bsp0'], { cwd, windowsHide: true },
            (error, stdout, stderr) => error
                ? reject(new Error(stderr.trim().replace(/\s*[\r\n]+\s*/g, ' ') || error.message))
                : resolve());
        try {
            os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
        } catch { }
    });
}

const ARCHIVE_NAME = 'backup.zip';

// On failure the backup stays as plain folders
async function archiveBackup(instancePath, backupConfig) {
    const archivePath = path.join(instancePath, ARCHIVE_NAME);
    const folders = backupConfig.backup_paths.map(backupPath => backupPath.folder_name);
    const retry = { force: true, maxRetries: 5, retryDelay: 100 };

    try {
        // Recorded so a restore can compare against the local save without unpacking
        const modified = await Promise.all(folders.map(async folder =>
            (await walkDirectory(path.join(instancePath, folder))).modifiedMs));

        // A backup made in the same minute shares this folder
        await fsOriginal.promises.rm(archivePath, retry);
        // -mcu=on: UTF-8 file names, safe across code pages
        await run7za(['a', '-tzip', '-mcu=on', '-mx=1', ARCHIVE_NAME, ...folders], instancePath);

        backupConfig.backup_paths.forEach((backupPath, index) => { backupPath.modified = modified[index]; });
        backupConfig.archive = ARCHIVE_NAME;

    } catch (error) {
        console.error(`Could not archive backup at ${instancePath}: ${error.message}`);
        await fsOriginal.promises.rm(archivePath, retry).catch(() => { });
        return;
    }

    for (const folder of folders) {
        await fsOriginal.promises.rm(path.join(instancePath, folder), { ...retry, recursive: true })
            .catch(error => console.error(`Could not remove ${folder} at ${instancePath}: ${error.message}`));
    }
}

// Lets backups from several devices share one folder
function getDevice() {
    return settings.deviceId ? { id: settings.deviceId, name: settings.deviceName || os.hostname() } : null;
}

// Removes the oldest non-permanent backups of a game beyond the limit
async function pruneBackups(gameBackupPath) {
    const nonPermanentBackups = [];
    for (const backup of fsOriginal.readdirSync(gameBackupPath)) {
        // A missing or unreadable config counts as non-permanent
        const backupConfig = await readJsonFile(path.join(gameBackupPath, backup, 'backup_info.json')).catch(() => null);
        if (!backupConfig?.is_permanent) {
            nonPermanentBackups.push({ backup, time: backupTime(backup, backupConfig) });
        }
    }

    nonPermanentBackups.sort((a, b) => a.time - b.time || a.backup.localeCompare(b.backup));
    for (const { backup } of nonPermanentBackups.slice(0, Math.max(0, nonPermanentBackups.length - settings.maxBackups))) {
        await fsOriginal.promises.rm(path.join(gameBackupPath, backup), { recursive: true, force: true });
    }
}

// Async: a sync copy holds the event loop for its whole duration, freezing the window
async function fsOriginalCopyFolder(source, target) {
    await fsOriginal.promises.mkdir(target, { recursive: true });

    const entries = await fsOriginal.promises.readdir(source, { withFileTypes: true });

    for (const entry of entries) {
        const sourcePath = path.join(source, entry.name);
        const destinationPath = path.join(target, entry.name);

        if (entry.isDirectory()) {
            await fsOriginalCopyFolder(sourcePath, destinationPath);
        } else {
            await fsOriginal.promises.copyFile(sourcePath, destinationPath);
        }
    }
}


// ======================================================================
// Export and import
// ======================================================================
async function exportBackups(count, exportPath, wikiIds = null) {
    const progressId = 'export';
    const progressTitle = i18next.t('alert.exporting');
    const sourcePath = settings.backupPath;

    try {
        if (!exportPath) {
            win.webContents.send('show-alert', 'warning', i18next.t('alert.empty_export_path'));
            return;
        }

        if (!status.exporting) {
            status.exporting = true;
            win.webContents.send('update-progress', progressId, progressTitle, 'start');

            // Build the list of relative paths to archive
            let itemsToArchive = [];

            const customEntriesPath = path.join(sourcePath, 'custom_entries.json');
            if (fsOriginal.existsSync(customEntriesPath)) {
                itemsToArchive.push('custom_entries.json');
            }

            const items = fsOriginal.readdirSync(sourcePath);
            let gameFolders = items.filter(item => {
                const fullPath = path.join(sourcePath, item);
                return fsOriginal.lstatSync(fullPath).isDirectory();
            });

            // Filter to selected games if wikiIds provided
            if (wikiIds && wikiIds.length > 0) {
                const wikiIdSet = new Set(wikiIds.map(String));
                gameFolders = gameFolders.filter(folder => wikiIdSet.has(folder));
            }

            // Newest backup instances per game, plus every permanent one regardless of count
            for (const gameId of gameFolders) {
                const gameFolderPath = path.join(sourcePath, gameId);
                let backups = fsOriginal.readdirSync(gameFolderPath).filter(item => {
                    const fullPath = path.join(gameFolderPath, item);
                    return fsOriginal.lstatSync(fullPath).isDirectory();
                });

                const permanentBackups = [];
                const nonPermanentBackups = [];
                for (const backup of backups) {
                    const info = await readJsonFile(path.join(gameFolderPath, backup, 'backup_info.json')).catch(() => null);
                    if (info?.is_permanent) {
                        permanentBackups.push(backup);
                    } else {
                        nonPermanentBackups.push({ backup, time: backupTime(backup, info) });
                    }
                }

                const selected = nonPermanentBackups
                    .sort((a, b) => b.time - a.time || b.backup.localeCompare(a.backup))
                    .slice(0, count)
                    .map(({ backup }) => backup);

                for (const backupFolder of [...permanentBackups, ...selected]) {
                    itemsToArchive.push(path.join(gameId, backupFolder));
                }
            }

            const timestamp = moment().format('YYYY-MM-DD_HH-mm');
            const finalFileName = `GSMBackup-${timestamp}.gsmr`;
            const finalDestPath = path.join(exportPath, finalFileName);

            const sevenOptions = {
                yes: true,
                recursive: true,
                $bin: sevenZipPath(),
                $progress: true,
                $raw: []
            };

            const originalCwd = process.cwd();
            process.chdir(sourcePath);
            const archiveStream = Seven.add(finalDestPath, itemsToArchive, sevenOptions);

            archiveStream.on('progress', (progress) => {
                if (progress.percent) {
                    win.webContents.send('update-progress', progressId, progressTitle, Math.floor(progress.percent));
                }
            });

            await new Promise((resolve, reject) => {
                archiveStream.on('end', resolve);
                archiveStream.on('error', reject);
            });

            process.chdir(originalCwd);
            win.webContents.send('update-progress', progressId, progressTitle, 'end');
            win.webContents.send('show-alert', 'success', i18next.t('alert.export_success'));
            status.exporting = false;
        }

    } catch (error) {
        console.error(`An error occurred while exporting backups: ${error.message}`);
        win.webContents.send('show-alert', 'modal', i18next.t('alert.error_during_export'), error.message);
        win.webContents.send('update-progress', progressId, progressTitle, 'end');
        status.exporting = false;
    }
}

async function importBackups(gsmPath) {
    const progressId = 'import';
    const progressTitle = i18next.t('alert.importing');
    const destinationPath = settings.backupPath;

    try {
        if (!status.importing) {
            status.importing = true;
            win.webContents.send('update-progress', progressId, progressTitle, 'start');

            // 1. Extract the GSMR file to a temporary directory
            const tempExtractPath = fsOriginal.mkdtempSync(path.join(os.tmpdir(), 'GSMImportTemp-'));
            const sevenOptions = {
                yes: true,
                recursive: true,
                $bin: sevenZipPath(),
                $progress: true,
                $raw: []
            };

            const extractStream = Seven.extractFull(gsmPath, tempExtractPath, sevenOptions);

            extractStream.on('progress', (progress) => {
                if (progress.percent) {
                    const overallProgress = Math.floor(progress.percent * 0.5);
                    win.webContents.send('update-progress', progressId, progressTitle, Math.floor(overallProgress));
                }
            });

            await new Promise((resolve, reject) => {
                extractStream.on('end', resolve);
                extractStream.on('error', reject);
            });

            const extractedItems = fsOriginal.readdirSync(tempExtractPath);

            // 2. Process the custom_entries.json file if present
            if (extractedItems.includes('custom_entries.json')) {
                const importedJsonPath = path.join(tempExtractPath, 'custom_entries.json');
                let importedEntries = [];
                try {
                    importedEntries = JSON.parse(fsOriginal.readFileSync(importedJsonPath, 'utf8'));
                } catch (e) {
                    console.error("Error parsing imported custom_entries.json:", e);
                }

                const destinationJsonPath = path.join(destinationPath, 'custom_entries.json');
                let destinationEntries = [];
                if (fsOriginal.existsSync(destinationJsonPath)) {
                    try {
                        destinationEntries = JSON.parse(fsOriginal.readFileSync(destinationJsonPath, 'utf8'));
                    } catch (e) {
                        console.error("Error parsing destination custom_entries.json:", e);
                    }
                }

                // Append only those entries that do not already exist (by wiki_page_id)
                importedEntries.forEach(imported => {
                    const exists = destinationEntries.some(dest => dest.wiki_page_id === imported.wiki_page_id);
                    if (!exists) {
                        destinationEntries.push(imported);
                    }
                });
                fsOriginal.writeFileSync(destinationJsonPath, JSON.stringify(destinationEntries, null, 2), 'utf8');
            }

            // 3. Process game backup folders
            let totalBackups = extractedItems.length;
            let processedBackups = 0;

            for (const item of extractedItems) {
                const itemPath = path.join(tempExtractPath, item);
                if (fsOriginal.lstatSync(itemPath).isDirectory()) {
                    const gameId = item;
                    const destGameFolder = path.join(destinationPath, gameId);

                    const backupFolders = fsOriginal.readdirSync(itemPath).filter(sub => {
                        const subPath = path.join(itemPath, sub);
                        return fsOriginal.lstatSync(subPath).isDirectory();
                    });

                    // Skip any backup instance the destination already has
                    for (const backupFolder of backupFolders) {
                        const srcBackupPath = path.join(itemPath, backupFolder);
                        const destBackupPath = path.join(destGameFolder, backupFolder);
                        if (!fsOriginal.existsSync(destBackupPath)) {
                            await fsOriginalCopyFolder(srcBackupPath, destBackupPath);
                        }
                    }
                }

                processedBackups++;
                const movingProgress = totalBackups ? Math.floor((processedBackups / totalBackups) * 50) : 50;
                const overallProgress = 50 + movingProgress;
                win.webContents.send('update-progress', progressId, progressTitle, overallProgress);
            }

            win.webContents.send('show-alert', 'success', i18next.t('alert.import_success'));
            status.importing = false;

            await fsOriginal.promises.rm(tempExtractPath, { recursive: true });
        }

    } catch (error) {
        console.error(`An error occurred while importing backups: ${error.message}`);
        win.webContents.send('show-alert', 'modal', i18next.t('alert.error_during_import'), error.message);
        status.importing = false;

    } finally {
        win.webContents.send('update-progress', progressId, progressTitle, 'end');
        win.webContents.send('update-backup-table');
        win.webContents.send('update-restore-table');
    }
}


// ======================================================================
// Local saves
// ======================================================================
async function openRegistryAtKey(keyPath) {
    // Set the "LastKey" preference in Regedit so it opens where we want
    const safeKey = keyPath.replace(/^HKEY_/, 'Computer\\HKEY_');
    const setLastKeyCommand = `reg add "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Applets\\Regedit" /v "LastKey" /t REG_SZ /d "${safeKey}" /f`;

    exec(setLastKeyCommand, (error) => {
        const regedit = spawn('regedit.exe', [], { detached: true, stdio: 'ignore', shell: true });
        regedit.unref();
    });
}

function deleteRegistryKey(keyPath) {
    return new Promise((resolve, reject) => {
        const cmd = `reg delete "${keyPath}" /f`;
        exec(cmd, (error, stdout, stderr) => {
            if (error) {
                console.error(`Failed to delete registry key: ${keyPath}`, stderr);
                resolve(false);
            } else {
                resolve(true);
            }
        });
    });
}

async function browseLocalSave(resolvedPaths) {
    try {
        const foldersToOpen = new Set();
        let registryKeyToOpen = null;

        // 1. Sort paths into Folders vs Registry
        for (const pathObj of resolvedPaths) {
            if (pathObj.type === 'reg') {
                // Only picking the first registry key to open the editor
                if (!registryKeyToOpen) {
                    registryKeyToOpen = pathObj.resolved;
                }
            } else {
                const fullPath = pathObj.resolved;
                if (fullPath && fsOriginal.existsSync(fullPath)) {
                    const stats = fsOriginal.statSync(fullPath);
                    if (stats.isFile()) {
                        foldersToOpen.add(path.dirname(fullPath));
                    } else if (stats.isDirectory()) {
                        foldersToOpen.add(fullPath);
                    }
                }
            }
        }

        const folders = Array.from(foldersToOpen);
        const hasRegistry = !!registryKeyToOpen;

        if (folders.length === 0 && !hasRegistry) {
            win.send('show-alert', 'warning', i18next.t('alert.no_local_save_found'));
            return;
        }

        // 2. Construct dynamic message
        let message = '';
        if (folders.length > 0 && hasRegistry) {
            message = i18next.t('alert.confirm_open_folders_and_reg', {
                count: folders.length
            });
        } else if (hasRegistry) {
            message = i18next.t('alert.confirm_open_reg');
        } else {
            message = i18next.t('alert.confirm_open_folders', {
                count: folders.length
            });
        }

        // 3. Prompt User
        const response = await dialog.showMessageBox(win, {
            type: 'question',
            title: i18next.t('main.browse_local_save'),
            message: message,
            buttons: [i18next.t('alert.yes'), i18next.t('alert.no')],
            defaultId: 0,
            cancelId: 1
        });

        // 4. Execute Actions
        if (response.response === 0) {
            // Open Folders
            for (const folder of folders) {
                await shell.openPath(folder);
            }

            // Open Registry
            if (hasRegistry && registryKeyToOpen) {
                await openRegistryAtKey(registryKeyToOpen);
            }
        }

    } catch (error) {
        console.error('Error browsing local saves:', error);
    }
}

async function deleteLocalSave(resolvedPaths) {
    try {
        // 1. Ask for confirmation
        const response = await dialog.showMessageBox(win, {
            type: 'warning',
            title: i18next.t('main.delete_local_save'),
            message: i18next.t('alert.confirm_delete_local_save_message'),
            buttons: [i18next.t('alert.yes'), i18next.t('alert.no')],
            defaultId: 1,
            cancelId: 1
        });

        // 2. Delete paths if confirmed
        if (response.response === 0) {
            let success = true;

            for (const pathObj of resolvedPaths) {
                // Case A: Registry
                if (pathObj.type === 'reg') {
                    if (pathObj.resolved) {
                        const regResult = await deleteRegistryKey(pathObj.resolved);
                        if (!regResult) success = false;
                    }
                }
                // Case B: Files/Folders
                else {
                    const fullPath = pathObj.resolved;
                    if (fullPath && fsOriginal.existsSync(fullPath)) {
                        try {
                            fsOriginal.rmSync(fullPath, { recursive: true, force: true });
                        } catch (err) {
                            console.error(`Failed to delete file path: ${fullPath}`, err);
                            success = false;
                        }
                    }
                }
            }

            if (!success) {
                win.send('show-alert', 'error', i18next.t('alert.delete_partial_failure'));
            }
            return true;
        }

        return false;

    } catch (error) {
        console.error('Error deleting local saves:', error);
        win.send('show-alert', 'error', i18next.t('alert.delete_failed'));
        return false;
    }
}


// ======================================================================
// Path resolution
// ======================================================================
const placeholder_mapping = {
    // Windows
    '{{p|username}}': os.userInfo().username,
    '{{p|userprofile}}': process.env.USERPROFILE || os.homedir(),
    '{{p|userprofile/documents}}': path.join(process.env.USERPROFILE || os.homedir(), 'Documents'),
    '{{p|userprofile/appdata/locallow}}': path.join(process.env.USERPROFILE || os.homedir(), 'AppData', 'LocalLow'),
    '{{p|appdata}}': process.env.APPDATA || path.join(process.env.USERPROFILE || os.homedir(), 'AppData', 'Roaming'),
    '{{p|localappdata}}': process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || os.homedir(), 'AppData', 'Local'),
    '{{p|programfiles}}': process.env.PROGRAMFILES || 'C:\\Program Files',
    '{{p|programdata}}': process.env.PROGRAMDATA || 'C:\\ProgramData',
    '{{p|public}}': path.join(process.env.PUBLIC || 'C:\\Users\\Public'),
    '{{p|windir}}': process.env.WINDIR || 'C:\\Windows',

    // Registry
    '{{p|hkcu}}': 'HKEY_CURRENT_USER',
    '{{p|hklm}}': 'HKEY_LOCAL_MACHINE',
    '{{p|wow64}}': 'HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node',

    // Mac
    '{{p|osxhome}}': os.homedir(),

    // Linux
    '{{p|linuxhome}}': os.homedir(),
    '{{p|xdgdatahome}}': process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'),
    '{{p|xdgconfighome}}': process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'),
};

const osKeyMap = {
    win32: 'win',
    darwin: 'mac',
    linux: 'linux'
};

// The install root holding this folder, or null; existsSync matches case like Windows
function findGameInstallPath(installFolder) {
    if (!installFolder) return null;

    for (const installPath of settings.gameInstalls) {
        const potentialPath = path.join(installPath, installFolder);
        if (fsOriginal.existsSync(potentialPath)) return potentialPath;
    }
    return null;
}


// ======================================================================
// Settings
// ======================================================================
function setLaunchAtStartup(enabled) {
    if (!app.isPackaged || (process.platform !== 'win32' && process.platform !== 'darwin')) {
        return;
    }

    const loginItemSettings = {
        openAtLogin: Boolean(enabled)
    };

    if (process.platform === 'win32') {
        loginItemSettings.path = process.execPath;
        loginItemSettings.args = [OPENED_AT_LOGIN_ARG];
        loginItemSettings.name = 'Game Save Manager';
    }

    app.setLoginItemSettings(loginItemSettings);
}

const loadSettings = () => {
    const userDataPath = app.getPath("userData");
    const appDataPath = app.getPath("appData");
    const settingsPath = path.join(userDataPath, "GSM Settings", "settings.json");

    const mapSupportedLanguage = (language) => {
        const locale = new Intl.Locale(language).maximize();
        if (locale.language === 'en') return 'en_US';
        if (locale.language === 'pt' && locale.region === 'BR') return 'pt_BR';
        if (locale.language === 'zh') return locale.script === 'Hant' ? 'zh_TW' : 'zh_CN';
        return null;
    };

    const preferredLanguages = app.getPreferredSystemLanguages();
    console.log(`Preferred languages: ${preferredLanguages}`);
    const detectedLanguage = preferredLanguages
        .map(mapSupportedLanguage)
        .find(Boolean) || 'en_US';

    // Default settings
    const defaultSettings = {
        theme: 'dark',
        language: detectedLanguage,
        backupPath: path.join(appDataPath, "GSM Backups"),
        exportPath: "",
        maxBackups: 5,
        archiveBackups: false,
        skipSaveConflictPrompt: false,
        exactRestore: false,
        deviceName: '',
        cloudConnector: null,
        cloudAccount: '',
        cloudBackupsPerGame: 2,
        cloudExcludedGames: [],
        launchAtStartup: false,
        minimizeToTrayOnClose: false,
        autoAppUpdate: true,
        autoDbUpdate: false,
        backupAllAccounts: false,
        saveUninstalledGames: true,
        gameInstalls: 'uninitialized',
        pinnedGames: [],
        hiddenGames: [],
        uninstalledGames: [],
        autoBackupGames: {}
    };

    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });

    try {
        const data = fs.readFileSync(settingsPath, 'utf8');
        settings = { ...defaultSettings, ...JSON.parse(data) };

    } catch (err) {
        console.error("Error loading settings, using defaults:", err);
        fs.writeFileSync(settingsPath, JSON.stringify(defaultSettings), 'utf8');
        settings = defaultSettings;
    }
};

async function saveSettings(keyOrUpdates, value) {
    const userDataPath = app.getPath('userData');
    const settingsPath = path.join(userDataPath, 'GSM Settings', 'settings.json');

    const updates = keyOrUpdates && typeof keyOrUpdates === 'object' && !Array.isArray(keyOrUpdates)
        ? keyOrUpdates
        : { [keyOrUpdates]: value };
    const updatedKeys = Object.keys(updates);
    const changedKeys = updatedKeys.filter((key) => !Object.is(settings[key], updates[key]));

    for (const [key, newValue] of Object.entries(updates)) {
        settings[key] = newValue;
    }

    const settingsSnapshot = JSON.stringify(settings);

    // Queue the complete settings transaction to prevent simultaneous writes and effects
    const saveOperation = writeQueue.then(async () => {
        await fs.promises.writeFile(settingsPath, settingsSnapshot);
        console.log(`Settings updated successfully: ${JSON.stringify(updates)}`);

        if (updatedKeys.includes('launchAtStartup')) {
            setLaunchAtStartup(updates.launchAtStartup);
        }

        if (changedKeys.includes('minimizeToTrayOnClose')) {
            updateTray();
        }

        if (changedKeys.includes('theme')) {
            BrowserWindow.getAllWindows().forEach((window) => {
                window.webContents.send('apply-theme', updates.theme);
            });
        }

        if (
            changedKeys.some((key) => ['gameInstalls', 'saveUninstalledGames', 'backupAllAccounts'].includes(key))
            && win && !win.isDestroyed()
        ) {
            win.webContents.send('update-backup-table');
        }

        if (changedKeys.includes('language')) {
            await i18next.changeLanguage(updates.language);
            BrowserWindow.getAllWindows().forEach((window) => {
                window.webContents.send('apply-language');
            });
            setAppMenu();
            updateTray();
        }

        return true;
    });

    const queuedSave = saveOperation.catch((err) => {
        console.error('Error in write queue:', err);
        return false;
    });
    writeQueue = queuedSave;

    const saved = await queuedSave;
    return saved ? changedKeys : null;
}

async function moveFilesWithProgress(sourceDir, destinationDir) {
    let totalSize = 0;
    let movedSize = 0;
    let errors = [];
    status.migrating = true;
    const progressId = 'migrate-backups';
    const progressTitle = i18next.t('alert.migrate_backups');

    const moveAndTrackProgress = async (srcDir, destDir) => {
        try {
            const items = fsOriginal.readdirSync(srcDir, { withFileTypes: true });

            for (const item of items) {
                const srcPath = path.join(srcDir, item.name);
                const destPath = path.join(destDir, item.name);

                if (item.isDirectory()) {
                    await fsOriginal.promises.mkdir(destPath, { recursive: true });
                    await moveAndTrackProgress(srcPath, destPath);
                } else {
                    const fileStats = fsOriginal.statSync(srcPath);
                    const readStream = fsOriginal.createReadStream(srcPath);
                    const writeStream = fsOriginal.createWriteStream(destPath);

                    readStream.on('data', (chunk) => {
                        movedSize += chunk.length;
                        const progressPercentage = Math.round((movedSize / totalSize) * 100);
                        win.webContents.send('update-progress', progressId, progressTitle, progressPercentage);
                    });

                    await new Promise((resolve, reject) => {
                        readStream.pipe(writeStream);
                        readStream.on('error', reject);
                        writeStream.on('error', reject);
                        writeStream.on('finish', () => {
                            fsOriginal.promises.utimes(destPath, fileStats.atime, fileStats.mtime)
                                .then(() => fsOriginal.promises.rm(srcPath))
                                .then(resolve)
                                .catch(reject);
                        });
                    });
                }
            }
            await fsOriginal.promises.rm(srcDir, { recursive: true });

        } catch (err) {
            errors.push(`Error moving file or directory: ${err.message}`);
        }
    };

    if (fsOriginal.existsSync(sourceDir)) {
        totalSize = await calculateDirectorySize(sourceDir, false);

        win.webContents.send('update-progress', progressId, progressTitle, 'start');
        await moveAndTrackProgress(sourceDir, destinationDir);
        win.webContents.send('update-progress', progressId, progressTitle, 'end');

        if (errors.length > 0) {
            console.log(errors);
            win.webContents.send('show-alert', 'modal', i18next.t('alert.error_during_backup_migration'), errors);
        } else {
            win.webContents.send('show-alert', 'success', i18next.t('alert.backup_migration_success'));
        }
    }
    await saveSettings('backupPath', destinationDir);
    win.webContents.send('update-restore-table');
    status.migrating = false;
}


module.exports = {
    createMainWindow,
    showMainWindow,
    getMainWin: () => win,
    getStatus: () => status,
    updateStatus,
    getSignedDownload,
    getCurrentVersion: () => appVersion,
    getLatestVersion,
    checkAppUpdate,
    startVersionPing,
    stopVersionPing,
    updateApp,
    getGameDisplayName,
    mapConcurrent,
    calculateDirectorySize,
    readJsonFile,
    writeJsonFile,
    walkDirectory,
    getLatestModificationTime,
    ensureWritable,
    getNewestBackup,
    fsOriginalCopyFolder,
    run7za,
    ARCHIVE_NAME,
    archiveBackup,
    getDevice,
    backupTime,
    formatBackupTime,
    pruneBackups,
    exportBackups,
    importBackups,
    browseLocalSave,
    deleteLocalSave,
    placeholder_mapping,
    findGameInstallPath,
    osKeyMap,
    loadSettings,
    saveSettings,
    readSvg,
    getSettings: () => settings,
    moveFilesWithProgress,
};
