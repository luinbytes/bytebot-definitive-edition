// A call to wait() settles `requested`, then hangs until release(value).
module.exports = function gate() {
    const entered = Promise.withResolvers();
    const held = Promise.withResolvers();
    return {
        requested: entered.promise,
        wait: () => { entered.resolve(); return held.promise; },
        release: held.resolve
    };
};
