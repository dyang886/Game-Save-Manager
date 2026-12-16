const { BrowserWindow, Notification, app, dialog, ipcMain, shell } = require('electron');

const { randomUUID } = require('crypto');
const fs = require('fs');
const fsOriginal = require('original-fs');
const os = require('os');
const path = require('path');

const i18next = require('i18next');
const Backend = require('i18next-fs-backend');
const { pinyin } = require('pinyin');

const {
    createMainWindow, showMainWindow, getMainWin, getStatus, updateStatus, checkAppUpdate, exportBackups,
    importBackups, browseLocalSave, deleteLocalSave, readJsonFile, writeJsonFile, backupTime, formatBackupTime,
    osKeyMap, loadSettings, saveSettings, getSettings,
    moveFilesWithProgress, getCurrentVersion, getLatestVersion, updateApp,
    startVersionPing, stopVersionPing
} = require('./global');
const { getGameData, initializeGameData, detectGamePaths, getAllAccountIds } = require('./gameData');
const { getGameDataFromDB, getAllGameDataFromDB, getGameTitlesByIds, backupGame, updateDatabase } = require('./backup');
const { getGameDataForRestore, restoreGame } = require("./restore");
const cloudSync = require('./cloudSync');
const {
    startAutoBackup, stopAutoBackup, getAutoBackupState, restoreAutoBackups,
    refreshAutoBackupWatchers, stopAllAutoBackups
} = require('./autoBackup');
const { showRowMenu, placeAndShowRowMenu, hideRowMenu } = require('./menuWindow');


// Setup hot reload for development
if (process.env.NODE_ENV === 'development' || !process.env.NODE_ENV) {
    try {
        const setupHotReload = require('./hotReload');
        setupHotReload();
    } catch (err) {
        console.error('Failed to setup hot reload:', err.message);
    }
}

app.commandLine.appendSwitch("lang", "en");
const gotTheLock = app.requestSingleInstanceLock();
let pendingGSMPath = null;

if (!gotTheLock) {
    app.quit();
} else {
    app.on('second-instance', (event, argv) => {
        const gsmPath = argv.find(arg => arg.toLowerCase().endsWith('.gsmr'));
        const uriPath = argv.find(arg => arg.startsWith('gamesavemanager://'));
        if (gsmPath) {
            showMainWindow();
            getMainWin().webContents.send('open-import-modal', gsmPath);
        }
        else if (uriPath) {
            const action = uriPath.replace('gamesavemanager://', '').replace('/', '');
            ipcMain.emit('notification-action', null, action);
        }
        else {
            // Launching the app again brings back a window hidden in the tray
            showMainWindow();
        }
    });

    app.on('will-quit', () => {
        stopAllAutoBackups();
        stopVersionPing();
    });

    if (process.platform === 'win32') {
        const gsmPath = process.argv.find(arg => arg.toLowerCase().endsWith('.gsmr'));
        if (gsmPath) {
            pendingGSMPath = gsmPath;
        }
    }
}

app.whenReady().then(async () => {
    app.setAsDefaultProtocolClient('gamesavemanager');

    loadSettings();
    await initializeI18next(getSettings().language);
    await initializeGameData();

    if (!getSettings().uid) {
        await saveSettings('uid', randomUUID());
    }

    if (!getSettings().deviceId) {
        await saveSettings('deviceId', randomUUID());
    }

    if (getSettings().gameInstalls === 'uninitialized') {
        await detectGamePaths();
        await saveSettings('gameInstalls', getGameData().detectedGamePaths);
    }

    await createMainWindow();
    app.setAppUserModelId(i18next.t('main.title'));

    if (getSettings().autoAppUpdate) {
        checkAppUpdate();
    }
    startVersionPing();

    await restoreAutoBackups();

    const announcedOffers = new Set();
    cloudSync.start((cloudState, storeChanged) => {
        const win = getMainWin();
        if (!win || win.isDestroyed()) return;

        win.webContents.send('cloud-state', cloudState);
        if (storeChanged) {
            win.webContents.send('update-backup-table');
            win.webContents.send('update-restore-table');
        }

        // In the tray or behind other windows, a newer save would otherwise go unnoticed
        for (const offer of cloudState.offers) {
            const offerId = `${offer.wikiId}/${offer.backupId}`;
            if (announcedOffers.has(offerId)) continue;
            announcedOffers.add(offerId);

            if (win.isVisible() && win.isFocused()) continue;
            const game = getSettings().language === 'zh_CN' && offer.zh_CN ? offer.zh_CN : offer.title;
            const notification = new Notification({
                title: i18next.t('main.title'),
                body: i18next.t('cloud.offer_notification', { game, device: offer.device, interpolation: { escapeValue: false } }),
            });
            notification.on('click', () => {
                showMainWindow();
                getMainWin().webContents.send('open-cloud-offers');
            });
            notification.show();
        }
    });

    getMainWin().webContents.once('did-finish-load', () => {
        if (pendingGSMPath) {
            getMainWin().webContents.send('open-import-modal', pendingGSMPath);
            pendingGSMPath = null;
        }
    });

    app.on("activate", () => {
        if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
        else showMainWindow();
    });
});

// Language settings
const initializeI18next = (language) => {
    return i18next
        .use(Backend)
        .init({
            lng: language,
            fallbackLng: "en_US",
            backend: {
                loadPath: path.join(__dirname, "../locale/{{lng}}.json"),
            },
        });
};

// ======================================================================
// Settings and dialogs
// ======================================================================

ipcMain.handle("translate", async (event, key, options) => {
    return i18next.t(key, options);
});

ipcMain.handle('save-settings', async (event, keyOrUpdates, value) => {
    const changedKeys = await saveSettings(keyOrUpdates, value);
    if (changedKeys === null) {
        return false;
    }

    if (changedKeys.includes('backupAllAccounts')) {
        await refreshAutoBackupWatchers();
    }

    if (changedKeys.includes('cloudBackupsPerGame') || changedKeys.includes('maxBackups')) {
        cloudSync.restartSync();
    }

    if (changedKeys.includes('cloudExcludedGames')) {
        // Offers depend only on what is already here, so they update even while offline
        await cloudSync.refreshOffers();
        cloudSync.restartSync();
    }

    return true;
});

ipcMain.on("load-theme", (event) => {
    event.reply("apply-theme", getSettings().theme);
});

ipcMain.handle("get-settings", () => {
    return getSettings();
});

ipcMain.handle("get-detected-game-paths", async () => {
    await detectGamePaths();
    return getGameData().detectedGamePaths;
});

ipcMain.handle('open-url', async (event, url) => {
    await shell.openExternal(url);
});

ipcMain.handle('open-backup-dialog', async () => {
    const focusedWindow = BrowserWindow.getFocusedWindow();

    const result = await dialog.showOpenDialog(focusedWindow, {
        title: i18next.t('settings.select_backup_path'),
        properties: ['openDirectory'],
        modal: true
    });

    if (result.filePaths.length > 0) {
        return path.join(result.filePaths[0], 'GSM Backups');
    }

    return null;
});

ipcMain.handle('open-dialog', async () => {
    const focusedWindow = BrowserWindow.getFocusedWindow();

    const result = await dialog.showOpenDialog(focusedWindow, {
        title: i18next.t('settings.select_path'),
        properties: ['openDirectory'],
        modal: true
    });

    return result;
});

ipcMain.handle('select-path', async (event, fileType) => {
    const focusedWindow = BrowserWindow.getFocusedWindow();

    let dialogOptions = {
        title: i18next.t('settings.select_path'),
        properties: []
    };

    switch (fileType) {
        case 'file':
            dialogOptions.properties = ['openFile'];
            break;
        case 'folder':
            dialogOptions.properties = ['openDirectory'];
            break;
        case 'registry':
            return null;
        case 'gsmr':
            dialogOptions.properties = ['openFile'];
            dialogOptions.filters = [
                { name: i18next.t('main.gsmr-file-type'), extensions: ['gsmr'] }
            ];
            break;
    }

    const result = await dialog.showOpenDialog(focusedWindow, {
        ...dialogOptions,
        modal: true
    });

    if (result.filePaths.length > 0) {
        return result.filePaths[0];
    }

    return null;
});

// ======================================================================
// Games and custom entries
// ======================================================================

// Sort objects using object.titleToSort
ipcMain.handle('sort-games', (event, games) => {
    const gamesWithSortedTitles = games.map((game) => {
        try {
            const isChinese = /[\u4e00-\u9fff]/.test(game.titleToSort);
            const titleToSort = isChinese
                ? pinyin(game.titleToSort, { style: pinyin.STYLE_NORMAL }).join(' ')
                : game.titleToSort.toLowerCase();
            return { ...game, titleToSort };

        } catch (error) {
            console.error(`Error sorting game ${game.titleToSort}: ${error.stack}`);
            getMainWin().webContents.send('show-alert', 'modal', `${i18next.t('alert.sort_failed', { game_name: game.titleToSort })}`, error.message);
            return { ...game, titleToSort: '' };
        }
    });

    return gamesWithSortedTitles.sort((a, b) => {
        return a.titleToSort.localeCompare(b.titleToSort);
    });
});

ipcMain.handle('save-custom-entries', async (event, jsonObj) => {
    try {
        const filePath = path.join(getSettings().backupPath, "custom_entries.json");
        let currentData = {};

        if (fsOriginal.existsSync(filePath)) {
            currentData = await readJsonFile(filePath);
        }

        if (JSON.stringify(currentData) !== JSON.stringify(jsonObj)) {
            await writeJsonFile(filePath, jsonObj);
            getMainWin().webContents.send('show-alert', 'success', i18next.t('alert.save_custom_success'));
            getMainWin().webContents.send('update-backup-table');
        }

    } catch (error) {
        console.error(`Error saving custom games: ${error.stack}`);
        getMainWin().webContents.send('show-alert', 'modal', i18next.t('alert.save_custom_error'), error.message);
    }
});

ipcMain.handle('load-custom-entries', async () => {
    try {
        const filePath = path.join(getSettings().backupPath, "custom_entries.json");

        const fileExists = fsOriginal.existsSync(filePath);
        if (!fileExists) {
            return [];
        }

        const jsonData = await readJsonFile(filePath);
        return jsonData;

    } catch (error) {
        console.error(`Error loading custom games: ${error.stack}`);
        getMainWin().webContents.send('show-alert', 'modal', i18next.t('alert.load_custom_error'), error.message);
        return [];
    }
});

ipcMain.handle('get-account-data', () => {
    return getAllAccountIds();
});

ipcMain.handle('get-platform', () => {
    return osKeyMap[os.platform()];
});

ipcMain.handle('get-uuid', () => {
    return randomUUID();
});

// ======================================================================
// Table data
// ======================================================================

ipcMain.handle('get-icon-map', async () => {
    return {
        'Custom': fs.readFileSync(path.join(__dirname, '../assets/custom.svg'), 'utf-8'),
        'Steam': fs.readFileSync(path.join(__dirname, '../assets/steam.svg'), 'utf-8'),
        'Ubisoft': fs.readFileSync(path.join(__dirname, '../assets/ubisoft.svg'), 'utf-8'),
        'EA': fs.readFileSync(path.join(__dirname, '../assets/ea.svg'), 'utf-8'),
        'Epic': fs.readFileSync(path.join(__dirname, '../assets/epic.svg'), 'utf-8'),
        'GOG': fs.readFileSync(path.join(__dirname, '../assets/gog.svg'), 'utf-8'),
        'Xbox': fs.readFileSync(path.join(__dirname, '../assets/xbox.svg'), 'utf-8'),
        'Blizzard': fs.readFileSync(path.join(__dirname, '../assets/battlenet.svg'), 'utf-8'),
    };
});

ipcMain.handle('fetch-backup-table-data', async (event, ignoreUninstalled, wikiId = null) => {
    const { games, errors } = await getGameDataFromDB(ignoreUninstalled, wikiId);

    if (errors.length > 0) {
        getMainWin().webContents.send('show-alert', 'modal', i18next.t('alert.backup_process_error_display'), errors);
    }

    return games;
});

ipcMain.on('update-backup-table', async (event) => {
    getMainWin().webContents.send('update-backup-table');
});

ipcMain.handle('backup-game', async (event, gameObj) => {
    return await backupGame(gameObj);
});

ipcMain.handle('fetch-restore-table-data', async (event, wikiId = null, sizeAllBackups = false) => {
    const { games, errors } = await getGameDataForRestore(wikiId, sizeAllBackups);

    if (errors.length > 0) {
        getMainWin().webContents.send('show-alert', 'modal', i18next.t('alert.restore_process_error_display'), errors);
    }

    return games;
});

ipcMain.handle('restore-game', async (event, gameObj, userActionForAll) => {
    const result = await restoreGame(gameObj, userActionForAll);
    if (result.restored) {
        await cloudSync.restored(gameObj.wiki_page_id, result.restored);
    }
    return result;
});

// Names by wiki id, for hidden games that may have no backups or be uninstalled
ipcMain.handle('get-game-titles', async (event, wikiIds) => {
    return await getGameTitlesByIds(wikiIds);
});

// ======================================================================
// Backup management
// ======================================================================

ipcMain.handle('confirm-delete-backup', async (event, wikiId, backupDate) => {
    try {
        const backupPath = path.join(getSettings().backupPath, wikiId.toString(), backupDate);
        const backupConfig = await readJsonFile(path.join(backupPath, 'backup_info.json')).catch(() => null);
        const formattedDate = formatBackupTime(backupTime(backupDate, backupConfig));

        const confirmTitle = i18next.t('alert.confirm_delete_backup_title');
        const baseMessage = i18next.t('alert.confirm_delete_backup_message');
        const confirmMessage = baseMessage.replace('{{backup_date}}', formattedDate);

        const response = await dialog.showMessageBox(getMainWin(), {
            type: 'warning',
            title: confirmTitle,
            message: confirmMessage,
            buttons: [i18next.t('alert.yes'), i18next.t('alert.no')],
            defaultId: 1,
            cancelId: 1
        });

        // If user clicked "Yes"
        if (response.response === 0) {
            fsOriginal.rmSync(backupPath, { recursive: true, force: true });
            cloudSync.backupDeleted(wikiId, backupDate);
            return true;
        }

        return false;

    } catch (error) {
        console.error(`Error deleting backup ${backupDate} for id ${wikiId}:`, error.message);
        getMainWin().webContents.send('show-alert', 'error', i18next.t('alert.backup_delete_failed'));
        return false;
    }
});

ipcMain.handle('update-backup-info', async (event, wikiId, backupDate, key, value) => {
    try {
        const configFilePath = path.join(getSettings().backupPath, wikiId.toString(), backupDate, 'backup_info.json');

        if (!fsOriginal.existsSync(configFilePath)) {
            throw new Error('Backup config file not found');
        }

        const backupConfig = await readJsonFile(configFilePath);
        backupConfig[key] = value;
        // When both devices edit a backup, the later edit wins
        backupConfig.updated = new Date().toISOString();
        await writeJsonFile(configFilePath, backupConfig);
        cloudSync.requestSync();

        return true;

    } catch (error) {
        console.error(`Error updating backup info for backup ${backupDate} for id ${wikiId}:`, error.message);
        getMainWin().webContents.send('show-alert', 'error', i18next.t('alert.backup_update_failed'));
        return false;
    }
});

// ======================================================================
// Cloud sync
// ======================================================================
ipcMain.handle('cloud-state', () => cloudSync.publicState());

ipcMain.handle('cloud-connect', async (event, connectorId, options = {}) => {
    try {
        await cloudSync.connect(connectorId, { cloudFolderPath: String(options.cloudFolderPath || '') });
        // Signing in happened in the browser: come back to the front
        showMainWindow();
        return null;
    } catch (error) {
        console.error(`Could not connect cloud sync: ${error.message}`);
        return error.message;
    }
});

ipcMain.handle('cloud-choose-folder', async (event, options = {}) => {
    try {
        await cloudSync.chooseFolder({ top: Boolean(options.top), web: Boolean(options.web) });
        showMainWindow();
        return null;
    } catch (error) {
        console.error(`Could not change the cloud folder: ${error.message}`);
        return error.message;
    }
});

ipcMain.on('cloud-open-folder', () => {
    const { location } = cloudSync.publicState();
    if (location) shell.openExternal(location.url);
});

ipcMain.handle('cloud-disconnect', () => cloudSync.disconnect());

ipcMain.on('cloud-cancel-connect', () => {
    cloudSync.cancelConnect();
});

ipcMain.on('cloud-sync-now', () => {
    cloudSync.requestSync(0);
});

// Answers the offer of a newer save from another device: restore it, keep this device's, or not now
ipcMain.handle('cloud-offer', async (event, wikiId, choice) => {
    await cloudSync.refreshOffers();
    const offer = cloudSync.publicState().offers.find(candidate => candidate.wikiId === String(wikiId));
    if (!offer) return { error: null };

    if (choice === 'dismiss') {
        await cloudSync.dismissOffer(wikiId);
        return { error: null };
    }

    const { games: localGames } = await getGameDataFromDB(false, wikiId);

    // Either choice changes what both tables show for the game
    const refreshTables = () => {
        getMainWin().webContents.send('update-backup-table');
        getMainWin().webContents.send('update-restore-table');
    };

    if (choice === 'keep') {
        await cloudSync.supersede(wikiId);
        const error = localGames[0] ? await backupGame(localGames[0]) : null;
        refreshTables();
        return { error };
    }

    const { games } = await getGameDataForRestore(wikiId);
    const backup = games[0] && games[0].backups.find(candidate => candidate.date === offer.backupId);
    if (!backup) return { error: i18next.t('alert.no_backups_found') };

    // The save here has changes of its own: keep them as a backup before they are replaced
    if (offer.status === 'conflict' && localGames[0]) {
        const backupError = await backupGame(localGames[0], { sidelined: true });
        if (backupError) return { error: backupError };
    }

    const result = await restoreGame({ ...games[0], backups: [backup] }, 'replace');
    if (result.restored) {
        await cloudSync.restored(wikiId, result.restored);
    }
    refreshTables();
    return result;
});

ipcMain.on('open-backup-folder', async (event, wikiId) => {
    const backupPath = path.join(getSettings().backupPath, wikiId.toString());
    if (fsOriginal.existsSync(backupPath) && fsOriginal.readdirSync(backupPath).length > 0) {
        await shell.openPath(backupPath);
    } else {
        getMainWin().webContents.send('show-alert', 'warning', i18next.t('alert.no_backups_found'));
    }
});

ipcMain.on('browse-local-save', async (event, resolvedPaths) => {
    browseLocalSave(resolvedPaths);
});

ipcMain.handle('confirm-delete-local-save', async (event, resolvedPaths) => {
    return await deleteLocalSave(resolvedPaths);
});

ipcMain.on('migrate-backups', (event, newBackupPath) => {
    const currentBackupPath = getSettings().backupPath;
    moveFilesWithProgress(currentBackupPath, newBackupPath);
});

ipcMain.handle('get-status', () => {
    return getStatus();
});

ipcMain.on('update-status', (event, statusKey, statusValue) => {
    console.log(`Updating status: ${statusKey} = ${statusValue}`);
    updateStatus(statusKey, statusValue);
});

// ======================================================================
// Versions and transfers
// ======================================================================

ipcMain.handle('get-current-version', () => {
    return getCurrentVersion();
});

ipcMain.handle('get-latest-version', () => {
    return getLatestVersion('GSM');
});

ipcMain.handle('update-database', async () => {
    await updateDatabase();
    return;
});

ipcMain.on('export-backups', (event, count, exportPath, wikiIds) => {
    exportBackups(count, exportPath, wikiIds);
});

ipcMain.on('import-backups', (event, gsmPath) => {
    importBackups(gsmPath);
});

ipcMain.handle('start-scan-full', async () => {
    if (!getStatus().scanning_full) {
        const { games, errors } = await getAllGameDataFromDB();

        if (errors.length > 0) {
            getMainWin().webContents.send('show-alert', 'modal', i18next.t('alert.backup_process_error_display'), errors);
        }

        return games;
    }
});

ipcMain.on('update-app', (event, latest_version) => {
    updateApp(latest_version);
});

// ======================================================================
// Auto backup
// ======================================================================

// Auto backup IPC handlers
ipcMain.handle('start-auto-backup', async (event, wikiId, mode, intervalMinutes) => {
    await startAutoBackup(wikiId, mode, intervalMinutes);
});

ipcMain.handle('stop-auto-backup', async (event, wikiId) => {
    return await stopAutoBackup(wikiId, true);
});

ipcMain.handle('get-auto-backup-state', () => {
    return getAutoBackupState();
});

// ======================================================================
// Row menu
// ======================================================================

// Floating row menu: the renderer builds the items, main owns only placement.
ipcMain.on('show-row-menu', (event, payload) => {
    showRowMenu(getMainWin(), payload);
});

ipcMain.on('row-menu-measured', (event, size) => {
    placeAndShowRowMenu(size);
});

ipcMain.on('hide-row-menu', () => {
    hideRowMenu();
});

ipcMain.on('row-menu-action', (event, action) => {
    hideRowMenu();
    const mainWin = getMainWin();
    if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send('row-menu-action', action);
    }
});
