const fsOriginal = require('original-fs');
const path = require('path');
const { pipeline } = require('stream/promises');

const TEMP_SUFFIX = '.uploading';

// A plain folder as the cloud: one a drive client keeps in sync, a network share, or another disk.
// Every connector offers these same operations on "/"-separated keys and knows nothing about games.
module.exports = function folderConnector({ cloudFolderPath: root }) {
    const resolve = (key) => path.join(root, ...key.split('/'));
    const version = (stats) => `${stats.size}-${Math.round(stats.mtimeMs)}`;

    // Written aside then renamed, so another device never lists a half-written file
    async function place(key, writeTo) {
        const target = resolve(key);
        await fsOriginal.promises.mkdir(path.dirname(target), { recursive: true });
        try {
            await writeTo(target + TEMP_SUFFIX);
        } catch (error) {
            await fsOriginal.promises.rm(target + TEMP_SUFFIX, { force: true }).catch(() => { });
            throw error;
        }
        await fsOriginal.promises.rename(target + TEMP_SUFFIX, target);
        return { version: version(await fsOriginal.promises.stat(target)) };
    }

    const copy = (from, to, onProgress = () => { }, signal) => pipeline(
        fsOriginal.createReadStream(from),
        async function* (source) {
            for await (const chunk of source) {
                onProgress(chunk.length);
                yield chunk;
            }
        },
        fsOriginal.createWriteStream(to),
        { signal });

    return {
        // Throws when the folder is missing or cannot be written to
        async check() {
            await fsOriginal.promises.access(root, fsOriginal.constants.R_OK | fsOriginal.constants.W_OK);
            return { account: root };
        },

        // Every file as { key, size, modified, version }; version changes whenever the content does
        async list() {
            const files = [];
            const walk = async (directory, prefix) => {
                for (const entry of await fsOriginal.promises.readdir(directory, { withFileTypes: true })) {
                    const key = prefix ? `${prefix}/${entry.name}` : entry.name;
                    if (entry.isDirectory()) {
                        await walk(path.join(directory, entry.name), key);
                    } else if (!entry.name.endsWith(TEMP_SUFFIX)) {
                        const stats = await fsOriginal.promises.stat(path.join(directory, entry.name));
                        files.push({ key, size: stats.size, modified: stats.mtimeMs, version: version(stats) });
                    }
                }
            };
            await walk(root, '');
            return files;
        },

        read(key) {
            return fsOriginal.promises.readFile(resolve(key));
        },

        write(key, data) {
            return place(key, tempPath => fsOriginal.promises.writeFile(tempPath, data));
        },

        upload(key, filePath, onProgress, signal) {
            return place(key, tempPath => copy(filePath, tempPath, onProgress, signal));
        },

        download(key, filePath, onProgress, signal) {
            return copy(resolve(key), filePath, onProgress, signal);
        },

        // A file, or everything under a folder key
        remove(key) {
            return fsOriginal.promises.rm(resolve(key), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        },
    };
};
