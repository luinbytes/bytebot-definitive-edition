module.exports = function regexCache(compile) {
    const cache = new Map();
    return pattern => {
        let regex = cache.get(pattern);
        if (!regex) {
            regex = compile(pattern);
            if (cache.size >= 256) cache.delete(cache.keys().next().value);
            cache.set(pattern, regex);
        }
        return regex;
    };
};
