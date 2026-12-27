const sharp = require('../utils/sharp');
const { MAX_IMAGE_PIXELS, MediaService } = require('./mediaService');
const { UserFacingError } = require('../utils/errorHandlerUtil');

const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const FORMATS = new Set(['png', 'jpeg', 'webp', 'gif']);
const EFFECTS = new Set([
    'blur', 'deepfry', 'flip', 'flop', 'grayscale', 'half-invert', 'invert',
    'normalize', 'pixelate', 'saturate', 'sepia', 'sharpen', 'shear',
    'stretch', 'threshold', 'tint'
]);

function outputLimit(value) {
    if (!Number.isFinite(value) || value <= 0) throw new Error('Image output limit must be positive.');
    return Math.min(value, MAX_OUTPUT_BYTES);
}

function integer(value, name, minimum, maximum) {
    if (!Number.isInteger(value) || value < minimum || value > maximum) {
        throw new UserFacingError(`Image ${name} must be ${minimum}-${maximum}.`);
    }
    return value;
}

function image(buffer) {
    return sharp(buffer, { failOn: 'warning', limitInputPixels: MAX_IMAGE_PIXELS, sequentialRead: true });
}

function encoder(pipeline, format, quality = 88) {
    switch (format) {
        case 'png': return pipeline.png({ compressionLevel: 9, palette: true, quality });
        case 'jpeg': return pipeline.jpeg({ quality, mozjpeg: true });
        case 'webp': return pipeline.webp({ quality, effort: 4 });
        case 'gif': return pipeline.gif({ effort: 3, colours: 256 });
        default: throw new UserFacingError('Unsupported image output format.');
    }
}

async function buffered(pipeline, signal) {
    signal?.throwIfAborted();
    pipeline.timeout({ seconds: 29 });
    const abort = () => pipeline.destroy(new Error('Image processing cancelled.'));
    signal?.addEventListener('abort', abort, { once: true });
    try {
        return await pipeline.toBuffer({ resolveWithObject: true });
    } finally {
        signal?.removeEventListener('abort', abort);
    }
}

async function bounded(pipeline, format, limit, signal, quality = 88) {
    limit = outputLimit(limit);
    let result = await buffered(encoder(pipeline, format, quality), signal);
    for (let attempt = 0; result.data.length > limit && attempt < 8; attempt++) {
        const width = Math.max(1, Math.floor(result.info.width * 0.75));
        if (width === result.info.width) break;
        result = await buffered(encoder(image(result.data).resize({ width }), format,
            Math.max(35, quality - ((attempt + 1) * 8))), signal);
    }
    if (result.data.length > limit) throw new UserFacingError('Processed image exceeds Discord\'s upload limit.');
    return {
        buffer: result.data,
        filename: `bytebot.${format === 'jpeg' ? 'jpg' : format}`,
        contentType: `image/${format}`,
        format,
        width: result.info.width,
        height: result.info.height
    };
}

function escapeXml(value) {
    return String(value).replace(/[&<>"']/g, character => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;'
    })[character]);
}

function text(value, name) {
    value = String(value || '').trim();
    if (!value || value.length > 120) throw new UserFacingError(`${name} text must be 1-120 characters.`);
    return value;
}

const LINE_SPACING = 1.2;

/** A safe upper estimate, in ems, of how wide bold sans-serif text renders. */
function textWidth(value) {
    let total = 0;
    for (const character of value) {
        if (/[ .,:;'"!|()ijlIftr]/.test(character)) total += 0.5;
        else if (/[mwMW@%&]/.test(character) || character > '\u2000') total += 1.15;
        else total += /[a-z]/.test(character) ? 0.72 : 0.86;
    }
    return total;
}

/** Wraps to a width in ems, splitting a word only when it cannot fit on a line by itself. */
function wrap(value, maximum) {
    const rows = [];
    for (const word of value.split(/\s+/)) {
        if (rows.length && textWidth(`${rows.at(-1)} ${word}`) <= maximum) {
            rows[rows.length - 1] += ` ${word}`;
            continue;
        }
        rows.push('');
        for (const character of word) {
            if (textWidth(rows.at(-1) + character) > maximum && rows.at(-1)) rows.push('');
            rows[rows.length - 1] += character;
        }
    }
    return rows;
}

/** The largest font, up to the preferred one, at which every word fits in the height allowed. */
function fitLabel(value, width, preferred, maxHeight = preferred * LINE_SPACING * 5) {
    for (let fontSize = preferred; ; fontSize -= 2) {
        const rows = wrap(value, (width * 0.95) / fontSize);
        const height = rows.length * fontSize * LINE_SPACING;
        if (height <= maxHeight || fontSize <= 10) return { rows, fontSize, height };
    }
}

function labelText({ rows, fontSize, height }, x, boxHeight) {
    const start = (boxHeight - height) / 2 + fontSize;
    return rows.map((row, index) => `<text x="${x}" y="${Math.round(start + index * fontSize * LINE_SPACING)}" text-anchor="middle"
        font-family="sans-serif" font-size="${fontSize}" font-weight="700" fill="#ffffff">${escapeXml(row)}</text>`).join('');
}

function captionBand(value, width) {
    const label = fitLabel(value, width, Math.max(18, Math.min(52, Math.floor(width / 11))));
    const height = Math.max(72, Math.ceil(label.height) + 24);
    return {
        height,
        svg: Buffer.from(`<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
            <rect width="100%" height="100%" fill="#000000"/>${labelText(label, width / 2, height)}</svg>`)
    };
}

async function normalized(buffer, width, height, signal) {
    return (await buffered(image(buffer).autoOrient().resize({
        width, height, fit: height ? 'cover' : 'inside', withoutEnlargement: false
    }).png(), signal)).data;
}

class ImageManipulationService {
    constructor(options = {}) {
        this.media = options.media || new MediaService(options);
    }

    async transform(input, operation, options = {}, maxBytes = MAX_OUTPUT_BYTES) {
        outputLimit(maxBytes);
        let format = 'png';
        let quality = 88;
        if (operation === 'resize') {
            integer(options.width, 'width', 1, 4096);
            if (options.height != null) integer(options.height, 'height', 1, 4096);
        } else if (operation === 'rotate') {
            if (!Number.isFinite(options.angle) || options.angle < -360 || options.angle > 360) {
                return Promise.reject(new UserFacingError('Image angle must be between -360 and 360.'));
            }
        } else if (operation === 'compress') {
            format = 'webp';
            quality = options.quality == null ? 75 : integer(options.quality, 'quality', 1, 100);
        } else if (operation === 'convert') {
            format = String(options.format || '').replace('jpg', 'jpeg');
            if (!FORMATS.has(format)) return Promise.reject(new UserFacingError('Unsupported image output format.'));
        } else {
            return Promise.reject(new UserFacingError('Unknown image transform.'));
        }

        return this.media.processImage(input, async (source, _directory, signal) => {
            let pipeline = image(source.buffer).autoOrient();
            if (operation === 'resize') pipeline = pipeline.resize({
                width: options.width, height: options.height || undefined,
                fit: 'inside', withoutEnlargement: true
            });
            if (operation === 'rotate') pipeline = pipeline.rotate(options.angle, { background: '#00000000' });
            return bounded(pipeline, format, maxBytes, signal, quality);
        });
    }

    async effect(input, effect, maxBytes = MAX_OUTPUT_BYTES) {
        outputLimit(maxBytes);
        if (!EFFECTS.has(effect)) return Promise.reject(new UserFacingError('Unknown image effect.'));
        return this.media.processImage(input, async (source, _directory, signal) => {
            let pipeline = image(source.buffer).autoOrient();
            // The source size is the stored one; autoOrient turns photos with these orientations on their side.
            const sideways = (await image(source.buffer).metadata()).orientation >= 5;
            const width = sideways ? source.height : source.width;
            const height = sideways ? source.width : source.height;
            switch (effect) {
                case 'blur': pipeline.blur(4); break;
                case 'deepfry': pipeline.modulate({ saturation: 2 }).linear(1.4, -20).sharpen(); break;
                case 'flip': pipeline.flip(); break;
                case 'flop': pipeline.flop(); break;
                case 'grayscale': pipeline.grayscale(); break;
                case 'invert': pipeline.negate({ alpha: false }); break;
                case 'normalize': pipeline.normalize(); break;
                case 'saturate': pipeline.modulate({ saturation: 1.8 }); break;
                case 'sepia': pipeline.recomb([
                    [0.393, 0.769, 0.189], [0.349, 0.686, 0.168], [0.272, 0.534, 0.131]
                ]); break;
                case 'sharpen': pipeline.sharpen(); break;
                case 'shear': pipeline.affine([[1, 0.25], [0, 1]], { background: '#00000000' }); break;
                case 'stretch': pipeline.resize({ width: Math.min(4096, Math.round(width * 1.5)), height, fit: 'fill' }); break;
                case 'threshold': pipeline.threshold(128); break;
                case 'tint': pipeline.tint('#ff69b4'); break;
                case 'pixelate': {
                    const small = await buffered(pipeline.resize({ width: Math.min(48, width), kernel: 'nearest' }).png(), signal);
                    pipeline = image(small.data).resize({ width, height, kernel: 'nearest', fit: 'fill' });
                    break;
                }
                case 'half-invert': {
                    const base = await buffered(pipeline.png(), signal);
                    const halfWidth = Math.max(1, Math.floor(base.info.width / 2));
                    const inverted = await buffered(image(base.data).extract({ left: 0, top: 0, width: halfWidth, height: base.info.height }).negate({ alpha: false }).png(), signal);
                    pipeline = image(base.data).composite([{ input: inverted.data, left: 0, top: 0 }]);
                    break;
                }
            }
            return bounded(pipeline, 'png', maxBytes, signal);
        });
    }

    async meme(input, kind, options = {}, maxBytes = MAX_OUTPUT_BYTES) {
        outputLimit(maxBytes);
        if (!['caption', 'compare'].includes(kind)) return Promise.reject(new UserFacingError('Unknown image meme.'));
        const first = text(options.first, 'First');
        const second = kind === 'caption' && !options.second ? null : text(options.second, 'Second');
        return this.media.processImage(input, async (source, _directory, signal) => {
            if (kind === 'compare') {
                const tile = await normalized(source.buffer, 320, 320, signal);
                const labels = Buffer.from(`<svg width="640" height="80" xmlns="http://www.w3.org/2000/svg">
                    <rect width="320" height="80" fill="#b42318"/><rect x="320" width="320" height="80" fill="#067647"/>
                    ${labelText(fitLabel(first, 320, 28, 72), 160, 80)}${labelText(fitLabel(second, 320, 28, 72), 480, 80)}
                </svg>`);
                const pipeline = sharp({ create: { width: 640, height: 400, channels: 4, background: '#111111' } })
                    .composite([{ input: labels, left: 0, top: 0 }, { input: tile, left: 0, top: 80 }, { input: tile, left: 320, top: 80 }]);
                return bounded(pipeline, 'png', maxBytes, signal);
            }
            const width = Math.max(320, Math.min(1024, source.width));
            const base = await normalized(source.buffer, width, null, signal);
            const metadata = await image(base).metadata();
            const top = captionBand(first, metadata.width);
            const bottom = second ? captionBand(second, metadata.width) : null;
            const pipeline = image(base).extend({ top: top.height, bottom: bottom?.height || 0, background: '#000000' })
                .composite([
                    { input: top.svg, left: 0, top: 0 },
                    ...(bottom ? [{ input: bottom.svg, left: 0, top: top.height + metadata.height }] : [])
                ]);
            return bounded(pipeline, 'png', maxBytes, signal);
        });
    }

    async dominant(input, maxBytes = MAX_OUTPUT_BYTES) {
        outputLimit(maxBytes);
        return this.media.processImage(input, async (source, _directory, signal) => {
            const pipeline = image(source.buffer).autoOrient().timeout({ seconds: 29 });
            signal.throwIfAborted();
            const { dominant } = await pipeline.stats();
            signal.throwIfAborted();
            const hex = `#${[dominant.r, dominant.g, dominant.b].map(value => value.toString(16).padStart(2, '0')).join('')}`.toUpperCase();
            return {
                ...await bounded(sharp({ create: { width: 128, height: 128, channels: 3, background: dominant } }), 'png', maxBytes, signal),
                hex
            };
        });
    }
}

module.exports = { EFFECTS, ImageManipulationService, MAX_OUTPUT_BYTES, bounded, escapeXml };
