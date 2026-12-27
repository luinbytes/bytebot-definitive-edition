const { parentPort } = require('worker_threads');
const regexCache = require('../utils/moderation/regexCache');
const getRegex = regexCache(pattern => new RegExp(pattern, 'iu'));

parentPort.on('message', ({ id, patterns, text }) => {
    try {
        for (const { name, pattern } of patterns) {
            if (getRegex(pattern).test(text)) {
                parentPort.postMessage({ id, matched: true, name });
                return;
            }
        }
        parentPort.postMessage({ id, matched: false });
    } catch (error) {
        parentPort.postMessage({ id, matched: false, error: error.message });
    }
});

parentPort.postMessage({ ready: true });
