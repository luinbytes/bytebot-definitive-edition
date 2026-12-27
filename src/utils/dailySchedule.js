const DAY_MS = 86400000;

/** Runs task at every UTC midnight. Returns the wait before the first run and a function that stops it. */
function scheduleDailyUtc(task) {
    const msUntilMidnight = DAY_MS - Date.now() % DAY_MS;
    let timer = setTimeout(() => {
        timer = setInterval(task, DAY_MS);
        task();
    }, msUntilMidnight);
    return { msUntilMidnight, stop: () => clearTimeout(timer) };
}

module.exports = { scheduleDailyUtc };
