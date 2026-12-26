import { showAlert, updateProgress, operationStartCheck, formatBackupTime, svgImage } from './utility.js';

let cloudState = null;
let applied = 0;

// Set as text, so skip i18next's escaping
const text = (key, values = {}) => window.i18n.translate(key, { ...values, interpolation: { escapeValue: false } });

// For the status button tooltip and the settings card
export const serviceLogo = (connector) => svgImage({ googleDrive: 'google-drive', oneDrive: 'onedrive', dropbox: 'dropbox', baidu: 'baidu-netdisk', webdav: 'webdav', s3: 's3' }[connector]);

export async function cloudStatusText(state) {
    if (state.phase === 'syncing') {
        return state.progress && state.progress.total > 0
            ? text('cloud.syncing_progress', { done: state.progress.done, total: state.progress.total })
            : text('cloud.syncing');
    }
    if (state.error) return text('cloud.sync_error', { error: state.error });
    return state.lastSync ? text('cloud.last_synced', { time: formatBackupTime(state.lastSync) }) : text('cloud.never_synced');
}

window.api.receive('cloud-state', (state) => {
    applyState(state);
});

window.api.receive('open-cloud-offers', () => {
    showOffersModal();
});

window.api.receive('apply-language', () => {
    if (cloudState) applyState(cloudState);
});

document.addEventListener('DOMContentLoaded', async () => {
    document.getElementById('cloud-status-button').addEventListener('click', () => {
        window.dispatchEvent(new CustomEvent('gsm-open-settings', { detail: 'cloud' }));
    });
    document.getElementById('cloud-offers-button').addEventListener('click', showOffersModal);
    document.getElementById('modal-cloud-offers-close').addEventListener('click', closeOffersModal);

    applyState(await window.api.invoke('cloud-state'));
});

async function applyState(state) {
    const known = new Set((cloudState ? cloudState.offers : state.offers).map(offer => `${offer.wikiId}/${offer.backupId}`));
    const arrived = state.offers.filter(offer => !known.has(`${offer.wikiId}/${offer.backupId}`));
    cloudState = state;
    window.dispatchEvent(new CustomEvent('gsm-cloud-state', { detail: state }));
    arrived.slice(0, 3).forEach(async (offer) => {
        showAlert('info', await window.i18n.translate('cloud.offer_notification', { game: await gameName(offer), device: offer.device }));
    });

    // Translations are async: an older state must not paint over a newer one
    const turn = ++applied;
    const statusText = state.connector ? await cloudStatusText(state) : '';
    const offersText = await text('cloud.offers_button', { count: state.offers.length });
    const logo = state.connector ? await serviceLogo(state.connector) : '';
    if (turn !== applied) return;

    const statusButton = document.getElementById('cloud-status-button');
    const statusIcon = document.getElementById('cloud-status-icon');
    statusButton.classList.toggle('hidden', !state.connector);
    statusButton.classList.toggle('inline-flex', Boolean(state.connector));
    if (state.connector) {
        document.getElementById('cloud-status-logo').src = logo;
        // Badge while syncing or after a failure
        const badge = 'absolute -right-1.5 -bottom-1 text-[0.625rem] leading-none rounded-full bg-white dark:bg-gray-900';
        statusIcon.className = state.phase === 'syncing' ? `fa-solid fa-arrows-rotate fa-spin text-blue-600 dark:text-blue-400 ${badge}`
            : state.error ? `fa-solid fa-circle-exclamation text-red-500 ${badge}` : 'hidden';
        statusButton.title = statusText;
    }

    const offersButton = document.getElementById('cloud-offers-button');
    offersButton.classList.toggle('hidden', state.offers.length === 0);
    offersButton.classList.toggle('inline-flex', state.offers.length > 0);
    document.getElementById('cloud-offers-count').textContent = offersText;

    if (!document.getElementById('modal-cloud-offers').classList.contains('hidden')) {
        state.offers.length > 0 ? renderOffers() : closeOffersModal();
    }
}

async function gameName(offer) {
    const settings = await window.api.invoke('get-settings');
    return settings.language === 'zh_CN' && offer.zh_CN ? offer.zh_CN : offer.title;
}

// ======================================================================
// Saves from other devices
// ======================================================================
function showOffersModal() {
    const modal = document.getElementById('modal-cloud-offers');
    const modalOverlay = document.getElementById('modal-overlay');

    if (!cloudState || cloudState.offers.length === 0 || !modalOverlay.classList.contains('hidden')) return;

    renderOffers();
    modal.classList.add('flex');
    modal.classList.remove('hidden');
    modalOverlay.classList.remove('hidden');
}

function closeOffersModal() {
    const modal = document.getElementById('modal-cloud-offers');
    if (modal.classList.contains('hidden')) return;

    modal.classList.add('hidden');
    modal.classList.remove('flex');
    document.getElementById('modal-overlay').classList.add('hidden');
}

async function renderOffers() {
    const offers = cloudState.offers;
    const cards = await Promise.all(offers.map(async (offer) => {
        const conflict = offer.status === 'conflict';
        const card = document.createElement('div');
        card.className = 'p-4 rounded-lg border border-gray-200 dark:border-gray-600';

        const line = (className, content) => {
            const element = document.createElement('div');
            element.className = className;
            element.textContent = content;
            card.appendChild(element);
        };
        line('font-medium text-gray-900 dark:text-white', await gameName(offer));
        line('mt-1 text-sm text-gray-600 dark:text-gray-300',
            `${await text(conflict ? 'cloud.offer_conflict' : 'cloud.offer_newer', { device: offer.device })} · ${formatBackupTime(offer.created)}`);
        if (conflict) {
            line('mt-1 text-sm text-gray-500 dark:text-gray-400', await text('cloud.offer_conflict_hint'));
        }

        const buttons = document.createElement('div');
        buttons.className = 'flex flex-wrap gap-2 mt-3';
        const button = (label, className, choice) => {
            const element = document.createElement('button');
            element.type = 'button';
            element.className = `select-none font-medium rounded-lg text-sm px-4 py-2 ${className}`;
            element.textContent = label;
            element.addEventListener('click', () => answerOffer(offer, choice));
            buttons.appendChild(element);
        };
        button(await text(conflict ? 'cloud.offer_use_theirs' : 'cloud.offer_restore', { device: offer.device }),
            'text-white bg-blue-700 hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-700', 'restore');
        if (conflict) {
            button(await text('cloud.offer_keep_mine'), 'text-white bg-gray-500 hover:bg-gray-600 dark:bg-gray-500 dark:hover:bg-gray-600', 'keep');
        }
        button(await text('cloud.offer_dismiss'),
            'text-gray-700 hover:bg-gray-200 dark:text-gray-300 dark:hover:bg-gray-600', 'dismiss');
        card.appendChild(buttons);
        return card;
    }));

    // The list may have changed while the labels were being translated
    if (offers === cloudState.offers) {
        document.getElementById('modal-cloud-offers-content').replaceChildren(...cards);
    }
}

async function answerOffer(offer, choice) {
    if (choice === 'dismiss') {
        await window.api.invoke('cloud-offer', offer.wikiId, choice);
        return;
    }

    if (!await operationStartCheck('restore')) return;

    const progressId = 'cloud-offer';
    const progressTitle = await window.i18n.translate(choice === 'keep' ? 'main.backup_in_progress' : 'main.restore_in_progress');
    const values = { game: await gameName(offer), device: offer.device };
    const buttons = document.querySelectorAll('#modal-cloud-offers-content button');

    window.api.send('update-status', 'restoring', true);
    buttons.forEach(button => { button.disabled = true; });
    updateProgress(progressId, progressTitle, 'start');
    try {
        const result = await window.api.invoke('cloud-offer', offer.wikiId, choice);
        if (result.error) {
            showAlert('modal', await window.i18n.translate('cloud.offer_failed', values), result.error);
        } else {
            showAlert('success', await window.i18n.translate(choice === 'keep' ? 'cloud.offer_kept' : 'cloud.offer_restored', values));
        }
    } finally {
        updateProgress(progressId, progressTitle, 'end');
        window.api.send('update-status', 'restoring', false);
        buttons.forEach(button => { button.disabled = false; });
    }
}
