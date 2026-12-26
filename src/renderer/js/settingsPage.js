import { showAlert, operationStartCheck, wrapNumberInput, updateTranslations, showSvgImages } from './utility.js';
import { cloudStatusText, serviceLogo } from './cloudSync.js';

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

// Storage signed in to with a form: what each field is sent as and the element it is, and the one kept secret
const FORMS = {
    webdav: { fields: { url: 'url', username: 'username', password: 'password', folder: 'folder' }, secret: 'password', show: 'cloud.show_password', hide: 'cloud.hide_password' },
    s3: {
        fields: { endpoint: 'endpoint', region: 'region', bucket: 'bucket', accessKey: 'access-key', secretKey: 'secret-key', folder: 'folder' },
        secret: 'secretKey', show: 'cloud.show_secret', hide: 'cloud.hide_secret',
    },
};

let cloudState = null;
let choosingFolder = false;  // while the browser has the folder page
let formsFilled = false;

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
    showSvgImages(document.getElementById('modal-settings'));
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

    storageChoices().forEach((choice) => choice.addEventListener('click', () => selectStorage(choice.dataset.storage)));

    document.querySelectorAll('[data-cloud-sign-in]').forEach((button) => button.addEventListener('click', async () => {
        // Resolves once the browser sign-in finishes
        setWaiting('signIn');
        const error = await window.api.invoke('cloud-connect', button.dataset.cloudSignIn);
        setWaiting(null);
        if (error) {
            showAlert('warning', await window.i18n.translate('cloud.connect_failed', { error }));
        }
    }));

    for (const storage of Object.keys(FORMS)) {
        element(`cloud-${storage}`).addEventListener('submit', async (event) => {
            event.preventDefault();
            setWaiting('connecting');
            const error = await window.api.invoke('cloud-connect', storage, formDetails(storage));
            setWaiting(null);
            if (error) {
                showAlert('warning', await window.i18n.translate('cloud.connect_failed', { error }));
            } else {
                secretField(storage).value = '';
                revealSecret(storage, false);
            }
        });

        element(`${storage}-reveal`).addEventListener('click', () => revealSecret(storage, secretField(storage).type === 'password'));

        element(`${storage}-browse`).addEventListener('click', async () => {
            setWaiting('browsing');
            const { folder, error } = await window.api.invoke('cloud-browse', storage, formDetails(storage));
            setWaiting(null);
            if (folder) {
                element(`${storage}-folder`).value = folder;
            } else if (error) {
                showAlert('warning', await window.i18n.translate('cloud.connect_failed', { error }));
            }
        });

        element(`${storage}-forget`).addEventListener('click', async () => {
            await window.api.invoke('cloud-forget-details', storage);
            element(`cloud-${storage}`).reset();
            element(`${storage}-forget`).classList.add('hidden');
            revealSecret(storage, false);
        });
    }

    element('cloud-sign-in-cancel').addEventListener('click', () => window.api.send('cloud-cancel-connect'));
    element('cloud-disconnect').addEventListener('click', async () => {
        await fillForms();
        window.api.invoke('cloud-disconnect');
    });
    element('cloud-open-folder').addEventListener('click', () => window.api.send('cloud-open-folder'));
    element('cloud-choose-cancel').addEventListener('click', () => window.api.send('cloud-cancel-connect'));
    element('cloud-notice-dismiss').addEventListener('click', () => window.api.send('cloud-dismiss-notice'));

    element('cloud-change-folder').addEventListener('click', changeFolder);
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

const storageChoices = () => [...document.querySelectorAll('#settings-cloud-storage [data-storage]')];
const chosenStorage = () => (storageChoices().find(choice => choice.getAttribute('aria-checked') === 'true') || storageChoices()[0]).dataset.storage;

// Only the chosen storage's sign-in button, none while signing in; WebDAV and S3 have a form instead
function selectStorage(storage, waiting = false) {
    storageChoices().forEach(choice => choice.setAttribute('aria-checked', String(choice.dataset.storage === storage)));
    document.querySelectorAll('[data-cloud-sign-in]').forEach((button) => {
        button.classList.toggle('hidden', waiting || button.dataset.cloudSignIn !== storage);
    });
    for (const form of Object.keys(FORMS)) element(`cloud-${form}`).classList.toggle('hidden', storage !== form);
}

async function revealSecret(storage, shown) {
    const button = element(`${storage}-reveal`);
    secretField(storage).type = shown ? 'text' : 'password';
    button.setAttribute('aria-pressed', String(shown));
    button.querySelector('i').className = `fa-solid ${shown ? 'fa-eye-slash' : 'fa-eye'}`;
    button.title = button.ariaLabel = await window.i18n.translate(FORMS[storage][shown ? 'hide' : 'show']);
}

const secretField = (storage) => element(`${storage}-${FORMS[storage].fields[FORMS[storage].secret]}`);
const formDetails = (storage) => Object.fromEntries(Object.entries(FORMS[storage].fields).map(([name, id]) => [name, element(`${storage}-${id}`).value]));

// The forms as they last connected
async function fillForms() {
    const last = await window.api.invoke('cloud-last-details');
    for (const [storage, { fields }] of Object.entries(FORMS)) {
        const details = last[storage];
        element(`${storage}-forget`).classList.toggle('hidden', !details);
        if (details) for (const [name, id] of Object.entries(fields)) element(`${storage}-${id}`).value = details[name];
    }
    formsFilled = true;
}

// The connected card shows one of these rows at a time
function showCloudRow(name) {
    for (const row of ['actions', 'choosing']) {
        element(`cloud-${row}`).classList.toggle('hidden', row !== name);
        element(`cloud-${row}`).classList.toggle('flex', row === name);
    }
}

async function changeFolder() {
    choosingFolder = true;
    showCloudRow('choosing');
    const { error, switched } = await window.api.invoke('cloud-choose-folder');
    choosingFolder = false;
    showCloudRow('actions');

    // Alerts are inserted as HTML, so folder names and errors keep i18next's escaping
    if (error) {
        showAlert('warning', await window.i18n.translate('cloud.change_folder_failed', { error }));
    } else {
        // Another backups folder is synced with rather than moved into
        const { location } = await window.api.invoke('cloud-state');
        showAlert('success', await window.i18n.translate(switched ? 'cloud.folder_switched' : 'cloud.folder_changed', { folder: locationText(location) }));
    }
}

// Sign-ins saved before full paths have none until the next sync
const locationText = (location) => [...(location.parents || []), location.name].join(' / ');

// The setup while busy: 'signIn' in the browser, 'connecting' or 'browsing' from the WebDAV form; null when idle
const WAITING_TEXT = { signIn: 'cloud.sign_in_waiting', connecting: 'cloud.connecting', browsing: 'cloud.choose_folder_waiting' };

async function setWaiting(mode) {
    const waiting = Boolean(mode);
    selectStorage(chosenStorage(), waiting);
    for (const storage of Object.keys(FORMS)) element(`${storage}-fields`).disabled = waiting;
    element('cloud-waiting').classList.toggle('hidden', !waiting);
    element('cloud-waiting').classList.toggle('flex', waiting);
    element('cloud-sign-in-cancel').classList.toggle('hidden', mode === 'connecting');
    storageChoices().forEach((choice) => { choice.disabled = waiting; });
    if (mode) {
        const text = element('cloud-waiting-text');
        text.dataset.i18n = WAITING_TEXT[mode];
        text.querySelector('.text-content').innerText = await window.i18n.translate(WAITING_TEXT[mode]);
    }
}

async function renderCloud() {
    // A code to enter if the browser asks for it (Baidu)
    const code = cloudState && cloudState.signInCode;
    if (code && !element('cloud-waiting').classList.contains('hidden')) {
        element('cloud-waiting-text').querySelector('.text-content').innerText = await window.i18n.translate('cloud.sign_in_code', { code });
    }

    const connected = Boolean(cloudState && cloudState.connector);
    element('cloud-setup').classList.toggle('hidden', connected);
    element('cloud-connected').classList.toggle('hidden', !connected);

    // Synced backups are always zips
    const zipOption = element('archive-backups');
    if (connected !== zipOption.disabled) {
        zipOption.disabled = connected;
        zipOption.checked = connected || zipOption.dataset.saved === 'true';
        element('archive-backups-hint').classList.toggle('hidden', !connected);
    }

    if (connected) {
        const plain = { interpolation: { escapeValue: false } };
        const storage = await window.i18n.translate(`cloud.storage_${cloudState.connector}`);
        element('cloud-logo').src = await serviceLogo(cloudState.connector);
        const target = cloudState.account ? await window.i18n.translate('cloud.target', { storage, account: cloudState.account, ...plain }) : storage;
        element('cloud-target').textContent = await window.i18n.translate('cloud.connected_to', { target, ...plain });
        element('cloud-status').textContent = await cloudStatusText(cloudState);
        element('cloud-status').classList.toggle('text-red-500', Boolean(cloudState.error) && cloudState.phase !== 'syncing');

        const { location, notice } = cloudState;
        element('cloud-open-folder').classList.toggle('hidden', !location);
        element('cloud-change-folder').classList.toggle('hidden', !cloudState.canChooseFolder);
        if (location) {
            // WebDAV folders have no page to open
            element('cloud-location').textContent = locationText(location);
            element('cloud-open-folder').disabled = !location.url;
            element('cloud-open-folder').title = location.url ? await window.i18n.translate('cloud.open_in_storage', { storage, ...plain }) : '';
        }
        // Chosen in the browser: the folder is moving
        const { folderMove } = cloudState;
        const choosingText = element('cloud-choosing-text');
        choosingText.dataset.i18n = folderMove ? 'cloud.moving_folder' : 'cloud.choose_folder_waiting';
        choosingText.querySelector('.text-content').innerText = folderMove && folderMove.total
            ? await window.i18n.translate('cloud.moving_folder_progress', { done: folderMove.done, total: folderMove.total })
            : await window.i18n.translate(choosingText.dataset.i18n);
        element('cloud-choose-cancel').classList.toggle('hidden', Boolean(folderMove));

        element('cloud-notice').classList.toggle('hidden', !notice);
        element('cloud-notice').classList.toggle('flex', Boolean(notice));
        if (notice) element('cloud-notice-text').textContent = await window.i18n.translate(notice.key, { folder: notice.folder, ...plain });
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
    element('archive-backups-hint').classList.add('hidden');
    element('skip-save-conflict').checked = Boolean(settings.skipSaveConflictPrompt);
    element('exact-restore').checked = Boolean(settings.exactRestore);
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

    showCloudRow(choosingFolder ? 'choosing' : 'actions');
    const offered = storageChoices().map(choice => choice.dataset.storage);
    selectStorage(offered.includes(settings.cloudConnector) ? settings.cloudConnector : offered[0]);
    setWaiting(null);
    for (const storage of Object.keys(FORMS)) revealSecret(storage, false);
    // Once, to keep what is typed afterwards
    if (!cloudState.connector && !formsFilled) await fillForms();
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
        backupAllAccounts: element('backup-scope-all').checked,
        skipSaveConflictPrompt: element('skip-save-conflict').checked,
        exactRestore: element('exact-restore').checked
    };

    if (!sameGameInstalls) {
        settingsUpdates.gameInstalls = gameInstallPaths;
    }

    // Forced on by cloud sync: keep the user's own choice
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
    row.className = 'game-path-item flex items-center gap-2 mb-3';
    row.innerHTML = `
        <div class="path-field grow min-w-0">
            <input type="text" readonly class="display-path field" />
            <button type="button" class="select-path path-btn">
                <i class="fa-solid fa-folder-open"></i>
            </button>
        </div>
        <button type="button" class="remove-path trash-btn">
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
