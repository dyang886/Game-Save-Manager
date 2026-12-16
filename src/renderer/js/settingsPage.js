import { showAlert, operationStartCheck, wrapNumberInput, updateTranslations } from './utility.js';
import { cloudStatusText } from './cloudSync.js';

const NAV_ACTIVE = ['bg-blue-700', 'text-white', 'dark:bg-blue-600'];
const NAV_INACTIVE = ['text-gray-700', 'hover:bg-gray-100', 'dark:text-gray-300', 'dark:hover:bg-gray-600'];

const ACCOUNT_LABELS = {
    steamId64: 'alert.steam_64_bit_id',
    steamAccountId: 'alert.steam_account_id',
    ubisoftAccountId: 'alert.ubisoft_account_id',
    epicAccountId: 'alert.epic_account_id',
    xboxAccountId: 'alert.xbox_account_id',
    rockstarAccountId: 'alert.rockstar_account_id'
};

const element = (id) => document.getElementById(`settings-${id}`);

let cloudState = null;

window.api.receive('open-settings-modal', () => {
    showSettingsModal();
});

window.addEventListener('gsm-open-settings', (event) => {
    showSettingsModal(event.detail);
});

window.addEventListener('gsm-cloud-state', (event) => {
    cloudState = event.detail;
    renderCloud();
});

document.addEventListener('DOMContentLoaded', () => {
    wrapNumberInput(element('max-backups'));
    wrapNumberInput(element('cloud-backups-per-game'));

    document.querySelectorAll('[data-settings-section]').forEach((button) => {
        button.addEventListener('click', () => selectSection(button.dataset.settingsSection));
    });

    document.getElementById('modal-settings-close').addEventListener('click', closeSettingsModal);

    // Theme and language apply at once; everything else waits for Save
    for (const key of ['theme', 'language']) {
        element(key).addEventListener('change', async (event) => {
            const saved = await window.api.invoke('save-settings', key, event.target.value);
            if (!saved) {
                showAlert('warning', await window.i18n.translate('settings.save-settings-error'));
            }
        });
    }

    element('select-backup-path').addEventListener('click', async () => {
        const result = await window.api.invoke('open-backup-dialog');
        if (result) {
            element('backup-path').value = result;
        }
    });

    for (const key of ['max-backups', 'cloud-backups-per-game']) {
        element(key).addEventListener('input', function () {
            const value = parseInt(this.value, 10);
            if (isNaN(value) || value < 1) {
                this.value = 1;
            } else if (value > 1000) {
                this.value = 1000;
            }
        });
    }

    element('cloud-select-folder').addEventListener('click', async () => {
        const result = await window.api.invoke('open-dialog');
        if (result.filePaths && result.filePaths.length > 0) {
            element('cloud-folder').value = result.filePaths[0];
        }
    });

    element('cloud-connect').addEventListener('click', async () => {
        const error = await window.api.invoke('cloud-connect', 'folder', { cloudFolderPath: element('cloud-folder').value.trim() });
        if (error) {
            showAlert('warning', await window.i18n.translate('cloud.connect_failed', { error }));
        }
    });

    element('cloud-storage').addEventListener('change', (event) => selectStorage(event.target.value));

    element('cloud-google-sign-in').addEventListener('click', async () => {
        // The browser takes over from here; the main process waits for Google to send it back
        setWaitingForGoogle(true);
        const error = await window.api.invoke('cloud-connect', 'googleDrive');
        setWaitingForGoogle(false);
        if (error) {
            showAlert('warning', await window.i18n.translate('cloud.connect_failed', { error }));
        }
    });

    element('cloud-google-cancel').addEventListener('click', () => window.api.send('cloud-cancel-connect'));
    element('cloud-disconnect').addEventListener('click', () => window.api.invoke('cloud-disconnect'));
    element('cloud-open-folder').addEventListener('click', () => window.api.send('cloud-open-folder'));
    element('cloud-choose-cancel').addEventListener('click', () => window.api.send('cloud-cancel-connect'));

    element('cloud-change-folder').addEventListener('click', () => showCloudRow('destination'));
    element('cloud-destination-cancel').addEventListener('click', () => showCloudRow('actions'));
    element('cloud-folder-top').addEventListener('click', () => changeFolder({ top: true }));
    element('cloud-folder-pick').addEventListener('click', () => changeFolder());
    element('cloud-folder-web').addEventListener('click', () => changeFolder({ web: true }));
    element('cloud-sync-now').addEventListener('click', () => window.api.send('cloud-sync-now'));

    element('auto-detect-paths').addEventListener('click', async () => {
        const detectedPaths = await window.api.invoke('get-detected-game-paths');
        if (detectedPaths && detectedPaths.length > 0) {
            detectedPaths.forEach((installPath) => {
                if (!isDuplicatePath(installPath)) {
                    addGameInstallPath(installPath);
                }
            });
        } else {
            showAlert('warning', await window.i18n.translate('settings.noPathsDetected'));
        }
    });

    element('add-path').addEventListener('click', () => addGameInstallPath(''));
    element('save').addEventListener('click', saveSettings);
});

function selectSection(name) {
    document.querySelectorAll('[data-settings-section]').forEach((button) => {
        const active = button.dataset.settingsSection === name;
        NAV_ACTIVE.forEach(cls => button.classList.toggle(cls, active));
        NAV_INACTIVE.forEach(cls => button.classList.toggle(cls, !active));
    });
    document.querySelectorAll('[data-settings-panel]').forEach((panel) => {
        panel.classList.toggle('hidden', panel.dataset.settingsPanel !== name);
    });
}

function selectStorage(storage) {
    element('cloud-storage').value = storage;
    document.querySelectorAll('[data-cloud-storage]').forEach((block) => {
        block.classList.toggle('hidden', block.dataset.cloudStorage !== storage);
    });
}

// The connected card shows one row at a time: its buttons, where the folder should go, or the wait for the browser
function showCloudRow(name) {
    for (const row of ['actions', 'destination', 'choosing']) {
        element(`cloud-${row}`).classList.toggle('hidden', row !== name);
        element(`cloud-${row}`).classList.toggle('flex', row === name);
    }
}

async function changeFolder({ top = false, web = false } = {}) {
    // As with signing in, the browser takes over until a folder is picked there
    showCloudRow(top ? 'actions' : 'choosing');
    const error = await window.api.invoke('cloud-choose-folder', { top, web });
    showCloudRow('actions');

    const plain = { interpolation: { escapeValue: false } };
    if (error) {
        showAlert('warning', await window.i18n.translate('cloud.change_folder_failed', { error, ...plain }));
    } else {
        const { location } = await window.api.invoke('cloud-state');
        showAlert('success', await window.i18n.translate('cloud.folder_changed', { folder: locationText(location), ...plain }));
    }
}

// The parent shows only when it is a folder the user picked for the app
const locationText = (location) => (location.parent ? `${location.parent} / ${location.name}` : location.name);

function setWaitingForGoogle(waiting) {
    element('cloud-google-sign-in').classList.toggle('hidden', waiting);
    element('cloud-google-waiting').classList.toggle('hidden', !waiting);
    element('cloud-google-waiting').classList.toggle('flex', waiting);
    element('cloud-storage').disabled = waiting;
}

// While connected, sync shows where it points and how it is doing; otherwise where to connect
async function renderCloud() {
    const connected = Boolean(cloudState && cloudState.connector);
    element('cloud-setup').classList.toggle('hidden', connected);
    element('cloud-connected').classList.toggle('hidden', !connected);

    // Synced backups are always zips, whatever the option says
    const zipOption = element('archive-backups');
    if (connected !== zipOption.disabled) {
        zipOption.disabled = connected;
        zipOption.checked = connected || zipOption.dataset.saved === 'true';
        element('archive-backups-hint').classList.toggle('hidden', !connected);
    }

    if (connected) {
        const plain = { interpolation: { escapeValue: false } };
        const target = cloudState.connector === 'googleDrive'
            ? await window.i18n.translate('cloud.google_target', { account: cloudState.account, ...plain })
            : cloudState.folderPath;
        element('cloud-target').textContent = await window.i18n.translate('cloud.connected_to', { target, ...plain });
        element('cloud-status').textContent = await cloudStatusText(cloudState);
        element('cloud-status').classList.toggle('text-red-500', Boolean(cloudState.error) && cloudState.phase !== 'syncing');

        const { location } = cloudState;
        element('cloud-open-folder').classList.toggle('hidden', !location);
        element('cloud-change-folder').classList.toggle('hidden', !location);
        if (location) {
            element('cloud-location').textContent = locationText(location);
            element('cloud-open-folder').title = await window.i18n.translate('cloud.open_in_drive');
        }
    }
}

function renderAccounts(accounts) {
    const detected = Object.entries(accounts || {}).filter(([, id]) => id && id !== 'N/A');
    const rows = detected.map(([platform, id]) => {
        const row = document.createElement('div');
        row.className = 'flex justify-between items-center text-sm';
        const label = document.createElement('span');
        label.className = 'text-content text-gray-700 dark:text-gray-300';
        label.dataset.i18n = ACCOUNT_LABELS[platform] || platform;
        const value = document.createElement('code');
        value.className = 'px-2 py-1 rounded bg-gray-200 dark:bg-gray-700 text-gray-900 dark:text-gray-100';
        value.textContent = id;
        row.append(label, value);
        return row;
    });

    if (rows.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'text-content text-sm text-gray-600 dark:text-gray-400';
        empty.dataset.i18n = 'alert.no_accounts_detected';
        rows.push(empty);
    }

    element('accounts').replaceChildren(...rows);
    updateTranslations(element('accounts'));
}

async function showSettingsModal(section = 'general') {
    const modal = document.getElementById('modal-settings');
    const modalOverlay = document.getElementById('modal-overlay');

    if (!modalOverlay.classList.contains('hidden')) return;

    const settings = await window.api.invoke('get-settings');
    if (!settings) return;
    cloudState = await window.api.invoke('cloud-state');

    element('theme').value = settings.theme;
    element('language').value = settings.language;
    element('backup-path').value = settings.backupPath;
    element('max-backups').value = settings.maxBackups;
    element('archive-backups').checked = settings.archiveBackups;
    element('archive-backups').dataset.saved = String(Boolean(settings.archiveBackups));
    element('archive-backups').disabled = false;
    element('cloud-folder').value = settings.cloudFolderPath || '';
    element('device-name').value = cloudState.device ? cloudState.device.name : '';
    element('cloud-backups-per-game').value = settings.cloudBackupsPerGame;
    element('launch-at-startup').checked = settings.launchAtStartup;
    element('minimize-to-tray-on-close').checked = settings.minimizeToTrayOnClose;
    element('auto-app-update').checked = settings.autoAppUpdate;
    element('auto-db-update').checked = settings.autoDbUpdate;
    element('save-uninstalled-games').checked = settings.saveUninstalledGames;

    element(settings.backupAllAccounts ? 'backup-scope-all' : 'backup-scope-current').checked = true;
    renderAccounts(await window.api.invoke('get-account-data'));

    element('game-paths').replaceChildren();
    if (Array.isArray(settings.gameInstalls)) {
        settings.gameInstalls.forEach(addGameInstallPath);
    }

    // A build without a Google client id offers the folder only
    for (const option of element('cloud-storage').options) {
        option.hidden = !cloudState.available.includes(option.value);
    }
    setWaitingForGoogle(false);
    showCloudRow('actions');
    selectStorage(settings.cloudConnector || cloudState.available.find(id => id === 'googleDrive') || 'folder');
    await renderCloud();
    selectSection(section);
    modal.classList.add('flex');
    modal.classList.remove('hidden');
    modalOverlay.classList.remove('hidden');
}

function closeSettingsModal() {
    const modal = document.getElementById('modal-settings');

    modal.classList.add('hidden');
    modal.classList.remove('flex');
    document.getElementById('modal-overlay').classList.add('hidden');
}

async function saveSettings() {
    const start = await operationStartCheck('change-settings');
    if (!start) return;

    const previousSettings = await window.api.invoke('get-settings');

    const gameInstallPaths = [...document.querySelectorAll('#settings-game-paths .display-path')]
        .map(input => input.value.trim())
        .filter(Boolean);
    const sameGameInstalls = Array.isArray(previousSettings.gameInstalls)
        && previousSettings.gameInstalls.length === gameInstallPaths.length
        && [...previousSettings.gameInstalls].sort().every((value, index) => value === [...gameInstallPaths].sort()[index]);

    const settingsUpdates = {
        maxBackups: element('max-backups').value,
        cloudBackupsPerGame: Number(element('cloud-backups-per-game').value),
        deviceName: element('device-name').value.trim(),
        launchAtStartup: element('launch-at-startup').checked,
        minimizeToTrayOnClose: element('minimize-to-tray-on-close').checked,
        autoAppUpdate: element('auto-app-update').checked,
        autoDbUpdate: element('auto-db-update').checked,
        backupAllAccounts: element('backup-scope-all').checked
    };

    if (!sameGameInstalls) {
        settingsUpdates.gameInstalls = gameInstallPaths;
    }

    // Held on by cloud sync, the option says nothing about what the user chose
    if (!element('archive-backups').disabled) {
        settingsUpdates.archiveBackups = element('archive-backups').checked;
        element('archive-backups').dataset.saved = String(settingsUpdates.archiveBackups);
    }

    if (previousSettings.saveUninstalledGames !== element('save-uninstalled-games').checked) {
        settingsUpdates.saveUninstalledGames = element('save-uninstalled-games').checked;
    }

    const newBackupPath = element('backup-path').value.trim();
    if (previousSettings.backupPath.trim() !== newBackupPath) {
        window.api.send('migrate-backups', newBackupPath);
    }

    const saved = await window.api.invoke('save-settings', settingsUpdates);
    showAlert(saved ? 'success' : 'warning',
        await window.i18n.translate(saved ? 'settings.save-settings-success' : 'settings.save-settings-error'));
}

function addGameInstallPath(installPath = '') {
    const row = document.createElement('div');
    row.className = 'flex mb-2 game-path-item';
    row.innerHTML = `
        <input type="text" readonly
            class="display-path grow min-w-0 bg-gray-50 border border-gray-300 text-gray-900 text-sm rounded-l-lg p-2.5 focus:outline-hidden dark:bg-gray-600 dark:border-gray-600 dark:placeholder-gray-400 dark:text-white" />
        <button type="button" class="select-path text-white bg-blue-700 hover:bg-blue-800 focus:outline-hidden font-medium rounded-r-lg text-sm px-4 py-2 dark:bg-blue-600 dark:hover:bg-blue-700">
            <i class="fa-solid fa-ellipsis"></i>
        </button>
        <button type="button" class="remove-path rounded-lg text-white bg-red-600 hover:bg-red-700 focus:outline-hidden font-medium text-sm px-4 py-2 ms-2 dark:bg-red-500 dark:hover:bg-red-600">
            <i class="fa-solid fa-trash"></i>
        </button>
    `;

    const pathInput = row.querySelector('.display-path');
    pathInput.value = installPath;

    row.querySelector('.select-path').addEventListener('click', async () => {
        const result = await window.api.invoke('open-dialog');
        if (result.filePaths && result.filePaths.length > 0) {
            if (!isDuplicatePath(result.filePaths[0], pathInput)) {
                pathInput.value = result.filePaths[0];
            } else {
                showAlert('warning', await window.i18n.translate('settings.gameInstallExists'));
            }
        }
    });

    row.querySelector('.remove-path').addEventListener('click', () => row.remove());

    element('game-paths').appendChild(row);
}

function isDuplicatePath(newPath, currentInput) {
    return [...document.querySelectorAll('#settings-game-paths .display-path')]
        .some(input => input !== currentInput && input.value.trim() === newPath.trim());
}
