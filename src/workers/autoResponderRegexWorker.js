const { parentPort } = require('worker_threads');
const regexCache = require('../utils/moderation/regexCache');

const getRegex = regexCache(trigger => new RegExp(trigger, 'i'));
const getWildcard = regexCache(trigger => new RegExp('^' + trigger.toLowerCase()
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.') + '$'));

parentPort.on('message', ({ id, content, trigger, matchType }) => {
    try {
        const matched = matchType === 'wildcard'
            ? getWildcard(trigger).test(content.toLowerCase())
            : getRegex(trigger).test(content);
        parentPort.postMessage({ id, matched });
    } catch {
        parentPort.postMessage({ id, matched: false });
    }
});

parentPort.postMessage({ ready: true });
