const { execFile, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const execOptions = { encoding: 'utf8', timeout: 5000, maxBuffer: 64 * 1024, shell: false };

function executableHealth(result) {
    const output = `${result.stdout || ''}${result.stderr || ''}`.trim().split('\n')[0].slice(0, 120);
    return result.status === 0 && !result.error
        ? { ready: true, detail: output || 'ready' }
        : { ready: false, detail: result.error?.code || result.error?.message || `exit ${result.status}` };
}

function helperCommands(paths = {
    tesseract: process.env.TESSERACT_PATH || 'tesseract',
    espeak: process.env.ESPEAK_NG_PATH || 'espeak-ng',
    ffmpeg: process.env.FFMPEG_PATH || 'ffmpeg',
    ffprobe: process.env.FFPROBE_PATH || 'ffprobe',
}) {
    return Object.entries(paths).map(([name, executable]) => [
        name, executable, [name === 'tesseract' || name === 'espeak' ? '--version' : '-version'],
    ]);
}

function helperDetails(helpers, options) {
    const resolve = options.resolve || require.resolve;
    let sharp;
    try {
        const version = options.sharpVersion
            ? options.sharpVersion()
            : JSON.parse(fs.readFileSync(path.join(path.dirname(resolve('sharp')), '..', 'package.json'))).version;
        sharp = { ready: true, detail: version };
    } catch (error) {
        sharp = { ready: false, detail: error.code || error.message };
    }
    let voiceReady = true;
    try {
        resolve('@discordjs/voice');
        resolve('opusscript');
    } catch {
        voiceReady = false;
    }
    return {
        sharp, ...helpers,
        music: {
            ready: helpers.ffmpeg.ready && helpers.ffprobe.ready && voiceReady,
            detail: voiceReady ? 'runtime ready' : 'voice dependencies unavailable',
        },
    };
}

function inspectHelpers(options = {}) {
    const run = options.spawnSync || spawnSync;
    const checks = helperCommands(options.paths).map(([name, executable, args]) => [
        name, executableHealth(run(executable, args, execOptions)),
    ]);
    return helperDetails(Object.fromEntries(checks), options);
}

async function inspectHelpersAsync() {
    const checks = await Promise.all(helperCommands().map(([name, executable, args]) =>
        new Promise(resolve => execFile(executable, args, execOptions, (error, stdout, stderr) => {
            const status = error ? (typeof error.code === 'number' ? error.code : null) : 0;
            let executionError = status === null && error;
            if (error?.killed && !error.code) executionError = { code: 'ETIMEDOUT' };
            if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') executionError = { code: 'ENOBUFS' };
            resolve([name, executableHealth({ status, error: executionError, stdout, stderr })]);
        }))
    ));
    return helperDetails(Object.fromEntries(checks), {});
}

module.exports = { inspectHelpers, inspectHelpersAsync };
