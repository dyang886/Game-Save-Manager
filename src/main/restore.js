const { BrowserWindow, dialog } = require('electron');

const { exec } = require('child_process');
const fsOriginal = require('original-fs');
const os = require('os');
const path = require('path');
const util = require('util');

const i18next = require('i18next');
const moment = require('moment');

const { resolvePlaceholder } = require('./gameData');
const {
    getGameDisplayName, mapConcurrent, calculateDirectorySize, walkDirectory, readJsonFile, writeJsonFile,
    ensureWritable, fsOriginalCopyFolder, run7za, backupTime, formatBackupTime,
    findGameInstallPath, getLatestModificationTime, getSettings
} = require('./global');

const execPromise = util.promisify(exec);


// A sample restore game object: {
//     "wiki_page_id": "97395",
//     "latest_backup": "2024/09/08 15:23",
//     "title": "Control",
//     "zh_CN": "控制",
//     "backup_size": 132168,
//     "backups": [
//         {
//             "date": "2024-09-08_15-23",
//             "title": "Control",
//             "zh_CN": "控制",
//             "backup_size": 132168,
//             "backup_paths": [
//                 {
//                     "folder_name": "path1",
//                     "template": "{{p|steam}}\\userdata\\477235894\\870780\\remote",
//                     "type": "folder",
//                     "install_folder": "Control"
//                 },
//                 {
//                     "folder_name": "path2",
//                     "template": "{{p|game}}\\renderer.ini",
//                     "type": "file",
//                     "install_folder": "Control"
//                 }
//             ]
//         }
//     ]
// }

// ======================================================================
// Backup discovery
// ======================================================================
// A copy kept before a restore is never "the latest", however recent
const newestFirst = (a, b) => Boolean(a.sidelined) - Boolean(b.sidelined)
    || backupTime(b.date, b) - backupTime(a.date, a) || b.date.localeCompare(a.date);

// A backup folder never changes once written, so its size is recorded on first sight
async function resolveBackupSize(backupFolderPath, backup) {
    if (Number.isFinite(backup.backup_size)) return;

    backup.backup_size = await calculateDirectorySize(backupFolderPath);

    const configFilePath = path.join(backupFolderPath, 'backup_info.json');
    const tempPath = `${configFilePath}.tmp`;

    try {
        // Written aside then renamed, as a torn write would cost the backup its only index
        const backupConfig = await readJsonFile(configFilePath);
        await writeJsonFile(tempPath, { ...backupConfig, backup_size: backup.backup_size });
        await fsOriginal.promises.rename(tempPath, configFilePath);
    } catch (error) {
        console.error(`Could not record backup size at ${backupFolderPath}: ${error.message}`);
        await fsOriginal.promises.rm(tempPath, { force: true }).catch(() => { });
    }
}

async function fetchBackups(wikiIdFolderPath, wikiId, errors, sizeAllBackups = false) {
    const backups = [];

    try {
        if (wikiId && !fsOriginal.existsSync(wikiIdFolderPath)) return null;
        const stats = fsOriginal.statSync(wikiIdFolderPath);
        if (!stats.isDirectory()) return null;

        // Configs only; sizes are resolved below, and only where one is actually needed
        const backupFolders = fsOriginal.readdirSync(wikiIdFolderPath);
        const folderResults = await Promise.all(backupFolders.map(async (backupFolder) => {
            const configFilePath = path.join(wikiIdFolderPath, backupFolder, 'backup_info.json');
            if (!fsOriginal.existsSync(configFilePath)) {
                return null;
            }

            const backupConfig = await readJsonFile(configFilePath).catch(err => {
                console.error(`Error reading backup config file at ${configFilePath}: ${err.stack}`);
                errors.push(`${i18next.t('alert.restore_process_error_config', { config_path: configFilePath })}: ${err.message}`);
                return null;
            });

            return backupConfig && {
                date: backupFolder,  // The folder name: an id, not the time to show or sort by
                time: backupTime(backupFolder, backupConfig),
                title: backupConfig.title,
                zh_CN: backupConfig.zh_CN,
                backup_size: backupConfig.backup_size ?? null,
                backup_paths: backupConfig.backup_paths,
                archive: backupConfig.archive || null,
                created: backupConfig.created || null,
                device: backupConfig.device || null,
                lineage: backupConfig.lineage || null,
                sidelined: backupConfig.sidelined || false,
                is_permanent: backupConfig.is_permanent || false,
                custom_name: backupConfig.custom_name || ''
            };
        }));
        backups.push(...folderResults.filter(Boolean));

        if (backups.length === 0) return null;

        const latestBackup = backups.sort(newestFirst)[0];
        const latestBackupFormatted = formatBackupTime(latestBackup.time);

        // The table shows only the latest backup's size; the rest wait until the modal asks
        await Promise.all((sizeAllBackups ? backups : [latestBackup])
            .map(backup => resolveBackupSize(path.join(wikiIdFolderPath, backup.date), backup)));

        return {
            wiki_page_id: wikiId,
            latest_backup: latestBackupFormatted,
            title: latestBackup.title,
            zh_CN: latestBackup.zh_CN,
            backup_size: latestBackup.backup_size,
            backups: backups
        };

    } catch (error) {
        console.error(`Error processing ${wikiIdFolderPath} for restore table display: ${error.stack}`);
        errors.push(`${i18next.t('alert.restore_process_error_path', { backup_path: wikiIdFolderPath })}: ${error.message}`);
        return null;
    }
}

async function getGameDataForRestore(wikiId = null, sizeAllBackups = false) {
    const backupPath = getSettings().backupPath;
    fsOriginal.mkdirSync(backupPath, { recursive: true });

    const errors = [];

    // If specific wikiId is provided, fetch only that game
    if (wikiId) {
        const wikiIdFolderPath = path.join(backupPath, wikiId.toString());
        const gameData = await fetchBackups(wikiIdFolderPath, wikiId, errors, sizeAllBackups);

        return {
            games: gameData ? [gameData] : [],
            errors: errors
        };
    }

    // Otherwise fetch all games
    const gameFolders = fsOriginal.readdirSync(backupPath);
    const gameData = await mapConcurrent(gameFolders, (gameFolder) =>
        fetchBackups(path.join(backupPath, gameFolder), gameFolder, errors)
    );

    return { games: gameData.filter(Boolean), errors };
}

// ======================================================================
// Restoring
// ======================================================================
async function restoreGame(gameObj, userActionForAll) {
    let localActionForAll = userActionForAll;
    const pathsToCheck = [];
    let gameNotInstalled = false;
    let steamNotInstalled = false;
    let ubisoftNotInstalled = false;
    let extractedPath = null;

    try {
        const gameBackupPath = path.join(getSettings().backupPath, gameObj.wiki_page_id.toString());

        const latestBackupFolder = gameObj.backups.sort(newestFirst)[0];
        const latestBackupPath = path.join(gameBackupPath, latestBackupFolder.date);

        // An archived backup is unpacked to a temp folder, and only once the restore goes ahead
        const archivePath = latestBackupFolder.archive
            && path.join(latestBackupPath, path.basename(latestBackupFolder.archive));
        if (archivePath) {
            extractedPath = await fsOriginal.promises.mkdtemp(path.join(os.tmpdir(), 'GSMRestoreTemp-'));
        }
        const sourceRoot = extractedPath || latestBackupPath;

        for (const backupPath of latestBackupFolder.backup_paths) {
            const sourcePath = path.join(sourceRoot, backupPath.folder_name);
            const destinationPath = resolveTemplatedRestorePath(backupPath.template, backupPath.install_folder);

            if (!archivePath && !fsOriginal.existsSync(sourcePath)) {
                console.warn(`Source path does not exist: ${sourcePath}`);
                continue;
            }

            if (backupPath.type !== 'reg' && !path.isAbsolute(destinationPath.replace(/^[/\\]+/, ''))) {
                const normalizedTemplate = backupPath.template.toLowerCase();

                if (normalizedTemplate.includes('{{p|game}}')) {
                    gameNotInstalled = true;
                } else if (normalizedTemplate.includes('{{p|steam}}')) {
                    steamNotInstalled = true;
                } else if (normalizedTemplate.includes('{{p|ubisoftconnect}}') || normalizedTemplate.includes('{{p|uplay}}')) {
                    ubisoftNotInstalled = true;
                }

                console.warn(`Destination path is not absolute: ${destinationPath}`);
                continue;
            }

            pathsToCheck.push({
                sourcePath, destinationPath, backupType: backupPath.type,
                modified: archivePath ? backupPath.modified : undefined
            });
        }

        // Check for any conflicts before proceeding with the restore
        const shouldProceed = await shouldSkip(pathsToCheck, getGameDisplayName(gameObj), localActionForAll);

        if (shouldProceed.actionForAll) {
            localActionForAll = shouldProceed.actionForAll;
        }
        if (shouldProceed.skip) {
            return { action: localActionForAll, error: `${i18next.t('alert.restore_game_error', { game_name: getGameDisplayName(gameObj) })}: ${i18next.t('alert.manually_skipped')}` };
        }

        if (archivePath) {
            await run7za(['x', archivePath, `-o${extractedPath}`]);
        }

        // Proceed with restoring all paths based on user's decision
        for (const { sourcePath, destinationPath, backupType } of pathsToCheck) {
            await ensureWritable(destinationPath);

            if (backupType === 'folder') {
                fsOriginal.mkdirSync(destinationPath, { recursive: true });
                await fsOriginalCopyFolder(sourcePath, destinationPath);
                // Only after the copy, so a restore that fails half way has removed nothing
                if (getSettings().exactRestore) await removeExtras(sourcePath, destinationPath);

            } else if (backupType === 'file') {
                fsOriginal.mkdirSync(path.dirname(destinationPath), { recursive: true });
                await fsOriginal.promises.copyFile(path.join(sourcePath, path.basename(destinationPath)), destinationPath);

            } else if (backupType === 'reg') {
                const registryFilePath = path.join(sourcePath, 'registry_backup.reg');
                const regImportCommand = `reg import "${registryFilePath}"`;
                await execPromise(regImportCommand);

            } else {
                console.warn(`Unknown backup type: ${backupType}`);
            }
        }

        if (gameNotInstalled) {
            throw Error(i18next.t('alert.game_not_installed'));
        } else if (steamNotInstalled) {
            throw Error(i18next.t('alert.steam_not_installed'));
        } else if (ubisoftNotInstalled) {
            throw Error(i18next.t('alert.ubisoft_not_installed'));
        }

        return { action: localActionForAll, error: null, restored: latestBackupFolder.date };

    } catch (error) {
        console.error(`Error during restore for game: ${getGameDisplayName(gameObj)}`, error.stack);
        return { action: localActionForAll, error: `${i18next.t('alert.restore_game_error', { game_name: getGameDisplayName(gameObj) })}: ${error.message}` };

    } finally {
        if (extractedPath) {
            await fsOriginal.promises.rm(extractedPath, { recursive: true, force: true }).catch(() => { });
        }
    }
}

// Leaves a save folder with nothing in it that its backup does not have
async function removeExtras(backupFolder, saveFolder) {
    for (const entry of await fsOriginal.promises.readdir(saveFolder, { withFileTypes: true })) {
        const backedUp = path.join(backupFolder, entry.name);
        const found = path.join(saveFolder, entry.name);

        if (!fsOriginal.existsSync(backedUp)) {
            await fsOriginal.promises.rm(found, { recursive: true, force: true });
        } else if (entry.isDirectory()) {
            await removeExtras(backedUp, found);
        }
    }
}

async function shouldSkip(pathsToCheck, gameDisplayName, userActionForAll) {
    // Switched off in settings, the warning is skipped and a newer save here is replaced like any other
    if (getSettings().skipSaveConflictPrompt) return { skip: false, actionForAll: userActionForAll };

    let latestSourceModTime = new Date(0);
    let latestDestModTime = new Date(0);

    // Loop through each source-destination pair to find the latest modification times
    for (const { sourcePath, destinationPath, modified } of pathsToCheck) {
        // An archived backup carries the time recorded when it was made
        const srcModTime = Number.isFinite(modified)
            ? moment(modified).startOf('minute').toDate()
            : await getLatestModificationTime(sourcePath);
        const destModTime = await getLatestModificationTime(destinationPath);

        if (srcModTime > latestSourceModTime) {
            latestSourceModTime = srcModTime;
        }
        if (destModTime > latestDestModTime) {
            latestDestModTime = destModTime;
        }
    }

    // If the destination files are newer than the source (backup), prompt the user
    if (latestSourceModTime < latestDestModTime) {
        if (userActionForAll) {
            return { skip: userActionForAll === 'skip', actionForAll: userActionForAll };
        }

        // Show the dialog to ask the user whether to replace or skip
        const response = await dialog.showMessageBox(BrowserWindow.getFocusedWindow(), {
            type: 'question',
            buttons: [i18next.t('alert.yes'), i18next.t('alert.no')],
            title: i18next.t('alert.save_conflict'),
            message: `${i18next.t('alert.save_conflict_detected', { game: gameDisplayName })}\n\n` +
                `${i18next.t('alert.machine_save_date', { machineTime: moment(latestDestModTime).format('YYYY-MM-DD HH:mm') })}\n` +
                `${i18next.t('alert.backup_save_date', { backupTime: moment(latestSourceModTime).format('YYYY-MM-DD HH:mm') })}\n\n` +
                `${i18next.t('alert.overwrite_prompt')}`,
            checkboxLabel: i18next.t('alert.do_this_for_all'),
            defaultId: 1, // Default to 'Skip'
            cancelId: 1,
            noLink: true,
            modal: true
        });

        const userChoice = response.response === 0 ? 'replace' : 'skip';
        const doForAll = response.checkboxChecked;

        return {
            skip: userChoice === 'skip',
            actionForAll: doForAll ? userChoice : null
        };
    }

    return { skip: false, actionForAll: null };
}

// ======================================================================
// Path resolution
// ======================================================================
// An unresolved {{p|game}} leaves a relative path, which reads as "not installed"
function resolveTemplatedRestorePath(templatedPath, installFolder) {
    const gameInstallPath = findGameInstallPath(installFolder) || 'gameNotInstalled';

    return templatedPath.replace(/\{\{p\|[^\}]+\}\}/gi, match =>
        resolvePlaceholder(match.toLowerCase().replace(/\\/g, '/'), gameInstallPath) || match);
}

// What a backup would overwrite on this device: whether its paths resolve here, and how new the save is
async function localSaveState(backup) {
    let restorable = false, exists = false, modified = 0;

    for (const backupPath of backup.backup_paths) {
        if (backupPath.type === 'reg') {
            restorable = true;
            continue;
        }
        const destinationPath = resolveTemplatedRestorePath(backupPath.template, backupPath.install_folder);
        if (!path.isAbsolute(destinationPath.replace(/^[/\\]+/, ''))) continue;

        restorable = true;
        const walked = await walkDirectory(destinationPath);
        exists = exists || walked.modifiedMs > 0;
        modified = Math.max(modified, walked.modifiedMs);
    }

    return { restorable, exists, modified };
}

module.exports = {
    getGameDataForRestore,
    restoreGame,
    localSaveState,
};