/** Joins whole lines up to a character limit, then says how many were left out. */
module.exports = function boundedList(lines, empty, { limit = 1800, more = count => `… ${count} more configured.` } = {}) {
    if (!lines.length) return empty;
    const full = lines.join('\n');
    if (full.length <= limit) return full;
    const room = limit - more(lines.length).length;
    const visible = [];
    let length = 0;
    for (const line of lines) {
        length += line.length + 1;
        if (length > room) break;
        visible.push(line);
    }
    return [...visible, more(lines.length - visible.length)].join('\n');
};
