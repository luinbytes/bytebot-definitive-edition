const { execFileSync } = require('child_process');
const path = require('path');

// jest's require.cache is sandboxed, so check a real Node process.
const CHILD = `
const Module = require('module');
const calls = [];
const load = Module._load;
Module._load = function (request, ...rest) {
    const loaded = load.call(this, request, ...rest);
    if (request === 'axios') {
        loaded.get = async url => {
            calls.push(url);
            return { data: { results: [{ url: 'https://nekos.best/api/v2/hug/12345678-1234-1234-1234-123456789012.gif' }] } };
        };
    }
    return loaded;
};
const hasAxios = () => Object.keys(require.cache).some(key => /[\\\\/]node_modules[\\\\/]axios[\\\\/]/.test(key));
const { FunService } = require('./src/services/funService');
const service = new FunService({ sqlite: { prepare: () => new Proxy(function () {}, { get: (self) => self }) }, setInterval: () => ({ unref() {} }), clearInterval() {} });
const before = hasAxios();
service.fetchRoleplay('hug').then(() => {
    console.log(JSON.stringify({ before, after: hasAxios(), calls }));
});
`;

test('FunService loads axios only on first HTTP use', () => {
    const out = execFileSync(process.execPath, ['-e', CHILD], {
        cwd: path.join(__dirname, '..'),
        encoding: 'utf8'
    });
    const result = JSON.parse(out.trim().split('\n').pop());
    expect(result.before).toBe(false);
    expect(result.after).toBe(true);
    expect(result.calls).toEqual(['https://nekos.best/api/v2/hug?amount=1']);
});
