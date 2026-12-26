window.api.send('load-theme');

window.api.receive('apply-theme', (theme) => {
    changeTheme(theme);
});

window.api.receive('show-alert', (type, message, modalContent) => {
    showAlert(type, message, modalContent);
});

window.api.receive('open-export-modal', () => {
    showExportModal();
});

window.api.receive('open-import-modal', (gsmPath) => {
    showImportModal(gsmPath);
});

window.api.receive('update-progress', (progressId, progressTitle, percentage) => {
    updateProgress(progressId, progressTitle, percentage);
});

// ======================================================================
// Translations and theme
// ======================================================================
// Cached per name
const svgCache = new Map();
export async function getSvgs(names) {
    const missing = names.filter(name => !svgCache.has(name));
    if (missing.length > 0) {
        for (const [name, svg] of Object.entries(await window.api.invoke('get-svgs', missing))) svgCache.set(name, svg);
    }
    return Object.fromEntries(names.map(name => [name, svgCache.get(name)]));
}

// Logos cover the same area of a square whatever their shape, so one size suits them all.
// One twice as wide as high fills the square's width; a square one takes 71% of it.
function evenOut(svg) {
    // A size of its own would stretch it
    return svg.replace(/<svg\b[^>]*>/, root => root.replace(/\s(?:width|height)="[^"]*"/g, '').replace(/viewBox="([^"]+)"/, (_, box) => {
        const [x, y, width, height] = box.trim().split(/[\s,]+/).map(Number);
        const side = Math.sqrt(width * height * Math.max(2, width / height, height / width));
        return `viewBox="${x - (side - width) / 2} ${y - (side - height) / 2} ${side} ${side}"`;
    }));
}

// As an image, so its ids cannot clash with another inline SVG's
export async function svgImage(name) {
    const svg = (await getSvgs([name]))[name];
    return svg ? `data:image/svg+xml,${encodeURIComponent(evenOut(svg))}` : '';
}

export async function showSvgImages(container) {
    await Promise.all([...container.querySelectorAll('img[data-svg]')].map(async (image) => { image.src = await svgImage(image.dataset.svg); }));
}

export async function updateTranslations(container) {
    container.querySelectorAll("[data-i18n]").forEach(async (el) => {
        const key = el.getAttribute("data-i18n");
        const translation = await window.i18n.translate(key);
        if (translation) {

            // The element itself has .text-content
            if (el.classList.contains('text-content')) {
                el.innerText = translation;
            }

            // The element has a child that contains .text-content
            const textContentElement = el.querySelector('.text-content');
            if (textContentElement) {
                textContentElement.innerText = translation;
            }
        }
    });

    // Translate placeholders
    container.querySelectorAll('[data-i18n-placeholder]').forEach(async element => {
        const i18nKey = element.getAttribute('data-i18n-placeholder');
        element.setAttribute('placeholder', await window.i18n.translate(i18nKey));
    });

    // Tooltips
    container.querySelectorAll('[data-i18n-title]').forEach(async element => {
        element.title = await window.i18n.translate(element.dataset.i18nTitle);
    });
}

function changeTheme(theme) {
    if (theme === 'dark') {
        document.documentElement.classList.add('dark');
    } else {
        document.documentElement.classList.remove('dark');
    }
}

// ======================================================================
// Alerts and modals
// ======================================================================
export async function showAlert(type, message, modalContent) {
    const alertContainer = document.getElementById('alert-container');

    const alertClasses = {
        info: 'text-blue-800 bg-blue-50 dark:bg-gray-800 dark:text-blue-400',
        error: 'text-red-800 bg-red-50 dark:bg-gray-800 dark:text-red-400',
        success: 'text-green-800 bg-green-50 dark:bg-gray-800 dark:text-green-400',
        warning: 'text-yellow-800 bg-yellow-50 dark:bg-gray-800 dark:text-yellow-300',
        modal: 'text-red-800 bg-red-50 dark:bg-gray-800 dark:text-red-400',
    };

    const icons = {
        info: 'fa-circle-info',
        error: 'fa-circle-xmark',
        success: 'fa-circle-check',
        warning: 'fa-triangle-exclamation',
        modal: 'fa-circle-xmark',
    };

    const alertElement = document.createElement('div');
    alertElement.className = `flex ml-auto max-w-max items-center p-4 mb-2 rounded-lg shadow-lg ring-1 ring-black/5 dark:ring-white/10 ${alertClasses[type]} animate-fadeInShift`;

    alertElement.innerHTML = `
        <i class="fa-solid ${icons[type]} shrink-0" aria-hidden="true"></i>
        <span class="sr-only">${type.charAt(0).toUpperCase() + type.slice(1)}</span>
        <div class="ms-3 text-sm font-medium">
            <span class="text-content">${message}</span>
        </div>
    `;

    if (type === 'modal') {
        alertElement.innerHTML += `
            <button type="button" class="ms-2 text-sm font-medium text-blue-600 underline dark:text-blue-400" data-i18n="alert.learn_more">
                <span class="text-content">Learn More</span>
            </button>
        `;

        alertElement.querySelector('button').addEventListener('click', () => {
            showInfoModal(message, modalContent);
        });

    } else {
        alertElement.innerHTML += `
            <button type="button"
                class="ms-2 -mx-1.5 -my-1.5 rounded-lg inline-flex items-center justify-center size-8 transition-colors duration-150 hover:bg-black/5 dark:hover:bg-white/10"
                aria-label="Close">
                <span class="sr-only">Close</span>
                <i class="fa-solid fa-xmark" aria-hidden="true"></i>
            </button>
        `;

        // Handle manual close
        alertElement.querySelector('button').addEventListener('click', () => {
            alertElement.classList.replace('animate-fadeInShift', 'animate-fadeOutShift');
            alertElement.addEventListener('animationend', () => {
                alertElement.remove();
            });
        });
    }

    alertContainer.appendChild(alertElement);
    updateTranslations(alertElement);

    // Handle automatic removal after 5 seconds
    setTimeout(() => {
        alertElement.classList.replace('animate-fadeInShift', 'animate-fadeOutShift');
        alertElement.addEventListener('animationend', () => {
            alertElement.remove();
        });
    }, 5000);
}

// Info modal, showing either "ok" or "yesno" style
export async function showInfoModal(modalTitle, modalContent, style = 'ok') {
    return new Promise(async (resolve) => {
        const modal = document.getElementById('modal-info');
        const modalOverlay = document.getElementById('modal-overlay');
        const modalTitleElement = document.getElementById('modal-info-title');
        const modalContentElement = document.getElementById('modal-info-content');
        const closeButton = document.getElementById('modal-info-close');
        const noButton = document.getElementById('modal-info-no');
        const confirmButton = document.getElementById('modal-info-confirm');

        modalTitleElement.textContent = modalTitle;

        // Handle mixed content: strings as plain text, arrays as list items
        if (Array.isArray(modalContent)) {
            const contentElements = modalContent.map(item => {
                if (Array.isArray(item)) {
                    // Nested array becomes a list
                    const listItems = item.map(listItem => `<li>${listItem}</li>`).join('');
                    return `<ul class="list-disc list-inside ml-3">${listItems}</ul>`;
                } else {
                    // String becomes a paragraph
                    return `<p>${item}</p>`;
                }
            }).join('');
            modalContentElement.innerHTML = contentElements;
        } else {
            modalContentElement.textContent = modalContent;
        }

        const closeModal = () => {
            modal.classList.add('hidden');
            modal.classList.remove('flex');
            modalOverlay.classList.add('hidden');
            cleanupListeners();
        };

        const cleanupListeners = () => {
            closeButton.removeEventListener('click', handleClose);
            noButton.removeEventListener('click', handleNo);
            confirmButton.removeEventListener('click', handleConfirm);
        };

        const handleClose = () => {
            closeModal();
            if (style === 'yesno') {
                resolve(false);
            } else {
                resolve(true);
            }
        };

        const handleNo = () => {
            closeModal();
            resolve(false);
        };

        const handleConfirm = () => {
            closeModal();
            resolve(true);
        };

        if (style === 'yesno') {
            noButton.style.display = '';
            noButton.textContent = await window.i18n.translate('alert.no');
            confirmButton.textContent = await window.i18n.translate('alert.yes');
        } else {
            noButton.style.display = 'none';
            confirmButton.textContent = 'OK';
        }

        modal.classList.add('flex');
        modal.classList.remove('hidden');
        modalOverlay.classList.remove('hidden');

        closeButton.addEventListener('click', handleClose);
        noButton.addEventListener('click', handleNo);
        confirmButton.addEventListener('click', handleConfirm);
    });
}

// ======================================================================
// Export and import
// ======================================================================
// Export modal
function showExportModal() {
    const modal = document.getElementById('modal-export');
    const modalOverlay = document.getElementById('modal-overlay');
    const modalExportCountInput = document.getElementById('modal-export-count');
    const modalExportPathInput = document.getElementById('modal-export-path');
    const modalExportPathSelectButton = document.getElementById('modal-export-select-path');

    if (!modalOverlay.classList.contains('hidden')) return;

    wrapNumberInput(modalExportCountInput);

    window.api.invoke('get-settings').then((settings) => {
        if (settings) {
            modalExportCountInput.max = settings.maxBackups;
            modalExportPathInput.value = settings.exportPath;
        }
    });

    if (!modal.dataset.listenerAdded) {
        modalExportCountInput.addEventListener('input', () => {
            const min = parseInt(modalExportCountInput.min, 10);
            const max = parseInt(modalExportCountInput.max, 10);
            let value = parseInt(modalExportCountInput.value, 10);

            if (isNaN(value) || value < 1) {
                modalExportCountInput.value = min;
            } else if (value > max) {
                modalExportCountInput.value = max;
            }
        });

        modalExportPathSelectButton.addEventListener('click', async () => {
            const result = await window.api.invoke('select-path', 'folder');
            if (result) {
                modalExportPathInput.value = result;
            }
        });
        modal.dataset.listenerAdded = true;
    }

    modal.classList.add('flex');
    modal.classList.remove('hidden');
    modalOverlay.classList.remove('hidden');

    document.getElementById('modal-export-close').addEventListener('click', closeExportModal);
    document.getElementById('modal-export-confirm').addEventListener('click', exportConfirm);
}

async function exportConfirm() {
    const start = await operationStartCheck('export');
    if (start) {
        const count = document.getElementById('modal-export-count').value;
        const exportPath = document.getElementById('modal-export-path').value;
        const scope = document.querySelector('input[name="export-scope"]:checked').value;

        let wikiIds = null;
        if (scope !== 'all') {
            // The restore table is the only one whose rows are guaranteed to have backups
            const table = document.querySelector(`#${scope}`);
            const selectedRows = table.querySelectorAll('.row-checkbox:checked');
            wikiIds = Array.from(selectedRows).map(checkbox => {
                return checkbox.closest('tr').getAttribute('data-wiki-id').trim();
            });
            if (wikiIds.length === 0) {
                showAlert('warning', await window.i18n.translate('alert.no_games_selected'));
                await closeExportModal();
                return;
            }
        }

        window.api.send("export-backups", count, exportPath, wikiIds);
    }
    await closeExportModal();
}

async function closeExportModal() {
    const modal = document.getElementById('modal-export');
    const modalOverlay = document.getElementById('modal-overlay');
    const modalExportPathInput = document.getElementById('modal-export-path');

    const saved = await window.api.invoke('save-settings', 'exportPath', modalExportPathInput.value);
    if (!saved) {
        showAlert('warning', await window.i18n.translate('settings.save-settings-error'));
    }

    modal.classList.add('hidden');
    modal.classList.remove('flex');
    modalOverlay.classList.add('hidden');
}

// Import modal
function showImportModal(gsmPath) {
    const modal = document.getElementById('modal-import');
    const modalOverlay = document.getElementById('modal-overlay');
    const modalImportPathInput = document.getElementById('modal-import-path');
    const modalImportPathSelectButton = document.getElementById('modal-import-select-path');

    if (!modalOverlay.classList.contains('hidden')) return;

    if (gsmPath) modalImportPathInput.value = gsmPath;
    if (!modal.dataset.listenerAdded) {
        modalImportPathSelectButton.addEventListener('click', async () => {
            const result = await window.api.invoke('select-path', 'gsmr');
            if (result) {
                modalImportPathInput.value = result;
            }
        });
        modal.dataset.listenerAdded = true;
    }

    modal.classList.add('flex');
    modal.classList.remove('hidden');
    modalOverlay.classList.remove('hidden');

    document.getElementById('modal-import-close').addEventListener('click', closeImportModal);
    document.getElementById('modal-import-confirm').addEventListener('click', importConfirm);
}

async function importConfirm() {
    const start = await operationStartCheck('import');
    if (start) {
        const importPath = document.getElementById('modal-import-path').value;
        window.api.send("import-backups", importPath);
    }
    closeImportModal();
}

function closeImportModal() {
    const modal = document.getElementById('modal-import');
    const modalOverlay = document.getElementById('modal-overlay');

    modal.classList.add('hidden');
    modal.classList.remove('flex');
    modalOverlay.classList.add('hidden');
}

// ======================================================================
// Progress
// ======================================================================
export function updateProgress(progressId, progressTitle, percentage) {
    const progressContainer = document.getElementById('progress-container');

    if (percentage === 'start') {
        const progressElement = document.createElement('div');
        progressElement.id = progressId;
        progressElement.className = "ml-auto max-w-max p-4 mb-2 rounded-lg bg-blue-50 shadow-lg ring-1 ring-black/5 dark:ring-white/10 dark:bg-gray-800 animate-fadeIn";
        progressElement.innerHTML = `
            <div class="flex justify-between mb-1 text-sm font-medium text-blue-700 dark:text-white">
                <span>${progressTitle}</span>
                <span id="${progressId}-percentage">0%</span>
            </div>
            <div class="w-60 bg-gray-200 rounded-full h-2.5 dark:bg-gray-700">
                <div id="${progressId}-bar" class="bg-blue-600 w-0 h-2.5 rounded-full transition-[width] duration-200"></div>
            </div>
        `;

        progressContainer.appendChild(progressElement);
        return;

    } else if (percentage === 'end') {
        const progressElement = document.getElementById(progressId);
        if (progressElement) progressElement.remove();
        return;
    }

    const progressBar = document.getElementById(`${progressId}-bar`);
    const progressPercentage = document.getElementById(`${progressId}-percentage`);
    progressBar.style.width = `${percentage}%`;
    progressPercentage.innerText = `${percentage}%`;
}

// ======================================================================
// Inputs and guards
// ======================================================================
// The recorded UTC time, in local time
export function formatBackupTime(time) {
    const date = new Date(time);
    const pad = (number) => String(number).padStart(2, '0');
    return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// Replaces the native spinners with styled chevron buttons
export function wrapNumberInput(input) {
    if (!input || input.type !== 'number' || input.dataset.wrapped) return;
    input.dataset.wrapped = 'true';

    const min = input.min !== '' ? parseInt(input.min, 10) : null;
    const max = input.max !== '' ? parseInt(input.max, 10) : null;

    // Create wrapper
    const wrapper = document.createElement('div');
    wrapper.className = 'relative inline-flex items-center w-full';

    // Transfer margin classes from input to wrapper
    for (const cls of [...input.classList]) {
        if (cls.startsWith('mb-') || cls.startsWith('mt-') || cls.startsWith('my-')) {
            wrapper.classList.add(cls);
            input.classList.remove(cls);
        }
    }

    input.parentNode.insertBefore(wrapper, input);
    wrapper.appendChild(input);
    input.classList.add('pr-8');

    // Create controls
    const controls = document.createElement('div');
    controls.className = 'absolute right-0 top-0 bottom-0 flex flex-col w-7';
    const btnClass = 'flex-1 flex items-center justify-center cursor-pointer text-gray-400 text-[0.6rem] hover:text-gray-800 dark:hover:text-white active:scale-125 transition-all duration-150';
    controls.innerHTML = `
        <button type="button" tabindex="-1" data-action="increment" class="${btnClass} items-end pb-0.5 rounded-tr-lg">
            <i class="fa-solid fa-chevron-up"></i>
        </button>
        <button type="button" tabindex="-1" data-action="decrement" class="${btnClass} items-start pt-0.5 rounded-br-lg">
            <i class="fa-solid fa-chevron-down"></i>
        </button>
    `;
    wrapper.appendChild(controls);

    // Button handlers
    controls.querySelectorAll('button[data-action]').forEach(btn => {
        btn.addEventListener('click', () => {
            const current = parseInt(input.value, 10) || 0;
            let next = btn.dataset.action === 'increment' ? current + 1 : current - 1;
            if (min !== null && next < min) next = min;
            if (max !== null && next > max) next = max;
            input.value = next;
            input.dispatchEvent(new Event('input'));
        });
    });
}

export async function operationStartCheck(operation) {
    const status = await window.api.invoke('get-status');

    // Each operation lists the status flags that must be false before it can start
    const statusChecks = {
        'backup': {
            restoring: 'alert.wait_for_restore',
            scanning_full: 'alert.wait_for_scan_full',
            migrating: 'alert.wait_for_migrate',
            updating_db: 'alert.wait_for_updating_db',
            exporting: 'alert.wait_for_export',
            importing: 'alert.wait_for_import',
            updating_backup: 'alert.wait_for_updating_backup',
            updating_restore: 'alert.wait_for_updating_restore'
        },
        'scan-full': {
            backuping: 'alert.wait_for_backup',
            restoring: 'alert.wait_for_restore',
            migrating: 'alert.wait_for_migrate',
            updating_db: 'alert.wait_for_updating_db',
            exporting: 'alert.wait_for_export',
            importing: 'alert.wait_for_import',
            updating_backup: 'alert.wait_for_updating_backup'
        },
        'restore': {
            restoring: 'alert.wait_for_restore',
            backuping: 'alert.wait_for_backup',
            migrating: 'alert.wait_for_migrate',
            importing: 'alert.wait_for_import',
            updating_backup: 'alert.wait_for_updating_backup',
            updating_restore: 'alert.wait_for_updating_restore'
        },
        'change-settings': {
            backuping: 'alert.wait_for_backup',
            restoring: 'alert.wait_for_restore',
            scanning_full: 'alert.wait_for_scan_full',
            migrating: 'alert.wait_for_migrate',
            updating_db: 'alert.wait_for_updating_db',
            exporting: 'alert.wait_for_export',
            importing: 'alert.wait_for_import',
            updating_backup: 'alert.wait_for_updating_backup',
            updating_restore: 'alert.wait_for_updating_restore'
        },
        'save-custom': {
            backuping: 'alert.wait_for_backup',
            restoring: 'alert.wait_for_restore',
            scanning_full: 'alert.wait_for_scan_full',
            migrating: 'alert.wait_for_migrate',
            exporting: 'alert.wait_for_export',
            importing: 'alert.wait_for_import',
            updating_backup: 'alert.wait_for_updating_backup'
        },
        'update-db': {
            updating_db: 'alert.wait_for_updating_db',
            backuping: 'alert.wait_for_backup',
            scanning_full: 'alert.wait_for_scan_full',
            importing: 'alert.wait_for_import',
            updating_backup: 'alert.wait_for_updating_backup'
        },
        'export': {
            exporting: 'alert.wait_for_export',
            backuping: 'alert.wait_for_backup',
            scanning_full: 'alert.wait_for_scan_full',
            migrating: 'alert.wait_for_migrate',
            importing: 'alert.wait_for_import',
            updating_backup: 'alert.wait_for_updating_backup',
            updating_restore: 'alert.wait_for_updating_restore'
        },
        'import': {
            importing: 'alert.wait_for_import',
            backuping: 'alert.wait_for_backup',
            restoring: 'alert.wait_for_restore',
            scanning_full: 'alert.wait_for_scan_full',
            migrating: 'alert.wait_for_migrate',
            exporting: 'alert.wait_for_export',
            updating_backup: 'alert.wait_for_updating_backup',
            updating_restore: 'alert.wait_for_updating_restore'
        },
    };

    const alerts = statusChecks[operation];
    for (const [key, message] of Object.entries(alerts)) {
        if (status[key]) {
            showAlert('warning', await window.i18n.translate(message));
            return false;
        }
    }

    return true;
}
