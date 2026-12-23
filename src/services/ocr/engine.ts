// @ts-nocheck
// OPŠTI OCR SERVIS (tesseract) i obrada slike skena, za sve sekcije platforme (DMS analiza, baza znanja AI-ja, kasnije ostalo).
// Kod je prenet iz DMS scanService.ts bez izmene logike (podešen na stvarnim skenovima); jedine izmene su izbor jezika
// (podrazumevano srpski latinica + engleski, kao ranije) i jedan red čekanja da se čitanja ne preklapaju.
// Javni, tipizirani ulaz za ostale module je ./index.ts.
import zlib from 'zlib';
import path from 'path';
import jpeg from 'jpeg-js';
import { createWorker } from 'tesseract.js';

export const OCR_LANGS = 'srp_latn+eng';
// Tamni trag je tamniji od svetle pozadine skena za ovoliko (svetli hemijski potpis nije 110 nego oko 150)
export const DARK_BELOW_BG = 60;

const workers = new Map();
// OCR čitanja idu jedno za drugim: više sekcija sme istovremeno da traži čitanje, a jedan tesseract radnik ih obrađuje redom
let queue = Promise.resolve();

/**
 * Slike iz PDF-a, redom kako su u fajlu (skenirani PDF ima jednu sliku po stranici).
 * JPEG (DCTDecode) se čita direktno; FlateDecode se raspakuje i pretvara u sive piksele.
 */
export function listImages(buf) {
    const text = buf.toString('latin1');
    const images = [];
    const re = /\/Subtype\s*\/Image/g;
    let m;
    while ((m = re.exec(text)) !== null) {
        const streamRe = /stream\r?\n/g;
        streamRe.lastIndex = m.index;
        const sm = streamRe.exec(text);
        if (!sm || sm.index - m.index > 2000) continue;

        // Rečnik samo ovog objekta: od zaglavlja "n 0 obj" do početka toka
        const dict = text.slice(Math.max(text.lastIndexOf('obj', m.index), 0), sm.index);
        const width = Number((dict.match(/\/Width\s+(\d+)/) || [])[1]);
        const height = Number((dict.match(/\/Height\s+(\d+)/) || [])[1]);
        const bpc = Number((dict.match(/\/BitsPerComponent\s+(\d+)/) || [])[1]);
        const filter = (dict.match(/\/Filter\s*\/(\w+)/) || [])[1];
        if (!width || !height) continue;

        const start = sm.index + sm[0].length;
        const end = text.indexOf('endstream', start);
        if (end < 0) continue;
        const data = buf.subarray(start, end);

        if (filter === 'DCTDecode') {
            images.push({ width, height, format: 'jpeg', data: trimToJpeg(data) });
        } else if (filter === 'FlateDecode' && bpc === 8) {
            const raw = inflateAny(data);
            if (!raw) continue;
            const comps = Math.round(raw.length / (width * height));
            if (comps !== 1 && comps !== 3) continue;
            images.push({ width, height, format: 'raw', comps, data: raw });
        }
    }
    return images;
}

// JPEG se završava sa FF D9; sve posle toga (npr. CRLF pre endstream) se odseca
export function trimToJpeg(data) {
    const eoi = data.lastIndexOf(Buffer.from([0xff, 0xd9]));
    return eoi > 0 ? data.subarray(0, eoi + 2) : data;
}

export function inflateAny(data) {
    try {
        return zlib.inflateSync(data);
    } catch (err) {
        try {
            return zlib.inflateRawSync(data);
        } catch (err2) {
            return null;
        }
    }
}

// Sivi pikseli stranice (osvetljenost 0–255), bez obzira na format slike
export function toGray(image) {
    if (image.format === 'jpeg') {
        // Veliki skenovi (npr. A3 ili 600 dpi) zahtevaju više memorije za dekodiranje
        const d = jpeg.decode(image.data, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 2048 });
        const gray = new Uint8Array(d.width * d.height);
        // Plavi pikseli (plavi pečat i plava olovka); crni tekst i crna ruka se ne računaju
        const blue = new Uint8Array(d.width * d.height);
        for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
            const r = d.data[p];
            const g = d.data[p + 1];
            const b = d.data[p + 2];
            gray[i] = r * 0.3 + g * 0.59 + b * 0.11;
            blue[i] = b - Math.max(r, g) > 15 ? 1 : 0;
        }
        return { width: d.width, height: d.height, gray, blue };
    }
    const { width, height, comps, data } = image;
    const gray = new Uint8Array(width * height);
    for (let i = 0; i < gray.length; i++) {
        const p = i * comps;
        gray[i] = comps === 1 ? data[p] : data[p] * 0.3 + data[p + 1] * 0.59 + data[p + 2] * 0.11;
    }
    return { width, height, gray, blue: new Uint8Array(width * height) };
}

// Okreće sliku za 90° (ccw: suprotno od kazaljke, cw: u smeru kazaljke)
export function rotateImage(img, turn) {
    const { width, height, gray, blue } = img;
    const outGray = new Uint8Array(width * height);
    const outBlue = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const nx = turn === 'ccw' ? y : height - 1 - y;
            const ny = turn === 'ccw' ? width - 1 - x : x;
            outGray[ny * height + nx] = gray[y * width + x];
            outBlue[ny * height + nx] = blue[y * width + x];
        }
    }
    return { width: height, height: width, gray: outGray, blue: outBlue };
}

// Prave reči: samo slova, bar 3 znaka i pouzdano prepoznate (šum sa skena daje mnogo lažnih "reči")
export const realWordCount = words => words.filter(w => w.confidence >= 70 && /^\p{L}{3,}$/u.test(w.text)).length;

// Preveliki sken (npr. 600 dpi) se smanjuje na najviše 3600 px po širini: OCR i analiza su brži, a potpisi ostaju čitljivi
const MAX_SCAN_WIDTH = 2600;
export const MAX_SCAN_PIXELS = 25e6;
export function downsampleImage(img, k) {
    const width = Math.floor(img.width / k);
    const height = Math.floor(img.height / k);
    const gray = new Uint8Array(width * height);
    const blue = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            gray[y * width + x] = img.gray[(y * k) * img.width + x * k];
            blue[y * width + x] = img.blue[(y * k) * img.width + x * k];
        }
    }
    return { width, height, gray, blue };
}

// Ugao nagiba skena: traži se ugao (±3°) pri kojem su tamni redovi najoštriji (najveći zbir kvadrata broja tamnih piksela po redu)
export function skewAngle(img, level) {
    const { width, height, gray } = img;
    const step = Math.max(1, Math.round(Math.max(width, height) / 900));
    const pts = [];
    for (let y = 0; y < height; y += step) for (let x = 0; x < width; x += step) if (gray[y * width + x] < level) pts.push(x, y);
    const offset = Math.hypot(width, height);
    const sharpness = deg => {
        const rad = deg * Math.PI / 180;
        const c = Math.cos(rad), s = Math.sin(rad);
        const bins = new Float64Array(Math.ceil(2 * offset / step) + 2);
        for (let i = 0; i < pts.length; i += 2) {
            const r = pts[i + 1] * c - pts[i] * s;
            bins[Math.floor((r + offset) / step)]++;
        }
        let score = 0;
        for (const b of bins) score += b * b;
        return score;
    };
    let best = 0;
    let bestScore = -1;
    for (let deg = -3; deg <= 3.0001; deg += 0.2) {
        const score = sharpness(deg);
        if (score > bestScore) { bestScore = score; best = deg; }
    }
    for (let deg = best - 0.2; deg <= best + 0.2001; deg += 0.02) {
        const score = sharpness(deg);
        if (score > bestScore) { bestScore = score; best = deg; }
    }
    return best * Math.PI / 180;
}

// Ispravlja nagib skena: rotacija oko središta (najbliži piksel), belo za praznine
export function deskewImage(img, angle) {
    const { width, height, gray, blue } = img;
    const c = Math.cos(angle), s = Math.sin(angle);
    const cx = width / 2, cy = height / 2;
    const outGray = new Uint8Array(width * height).fill(255);
    const outBlue = new Uint8Array(width * height);
    for (let yo = 0; yo < height; yo++) {
        for (let xo = 0; xo < width; xo++) {
            const dx = xo - cx, dy = yo - cy;
            const xs = Math.round(dx * c - dy * s + cx);
            const ys = Math.round(dx * s + dy * c + cy);
            if (xs < 0 || ys < 0 || xs >= width || ys >= height) continue;
            outGray[yo * width + xo] = gray[ys * width + xs];
            outBlue[yo * width + xo] = blue[ys * width + xs];
        }
    }
    return { width, height, gray: outGray, blue: outBlue };
}

// Ležeća stranica: tekst može biti okrenut za 90°, pa se proba svaki smer i uzima onaj sa više pravih reči
export async function readPage(page, langs = OCR_LANGS) {
    let original = toGray(page);
    if (original.width > MAX_SCAN_WIDTH) original = downsampleImage(original, Math.ceil(original.width / MAX_SCAN_WIDTH));
    const turns = original.width > original.height ? [null, 'ccw', 'cw'] : [null];
    let best = null;
    for (const turn of turns) {
        const img = turn ? rotateImage(original, turn) : original;
        const ocr = await recognizeWords(grayToPng(img.width, img.height, img.gray), langs);
        if (!best || realWordCount(ocr.words) > realWordCount(best.ocr.words)) best = { img, ocr, turn };
    }
    // Nagib skena meri se na uspravnoj stranici; ako ga ima (0,1° i više), stranica se ispravlja i čita ponovo
    const level = backgroundLevel(best.img.gray) - DARK_BELOW_BG;
    const skew = skewAngle(best.img, level);
    if (Math.abs(skew) >= 0.1 * Math.PI / 180) {
        const img = deskewImage(best.img, skew);
        const ocr = await recognizeWords(grayToPng(img.width, img.height, img.gray), langs);
        return { ...img, words: ocr.words, lines: ocr.lines, lineBoxes: ocr.lineBoxes, orientation: best.turn || 'none', skewDeg: skew * 180 / Math.PI };
    }
    return { ...best.img, words: best.ocr.words, lines: best.ocr.lines, lineBoxes: best.ocr.lineBoxes, orientation: best.turn || 'none', skewDeg: 0 };
}

const CRC_TABLE = (() => {
    const table = [];
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return table;
})();

export function crc32(buf) {
    let c = 0xffffffff;
    for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

export function pngChunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
}

// Sivi pikseli u PNG (za OCR)
export function grayToPng(width, height, gray) {
    const rows = Buffer.alloc((width + 1) * height);
    for (let y = 0; y < height; y++) {
        rows.set(gray.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // dubina boje
    ihdr[9] = 0; // siva skala
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', zlib.deflateSync(rows)),
        pngChunk('IEND', Buffer.alloc(0))
    ]);
}

export function ocrWorker(langs = OCR_LANGS) {
    if (!workers.has(langs)) {
        // Jezički fajlovi su u repozitorijumu (resources/tessdata), pa OCR radi i bez interneta
        workers.set(langs, createWorker(langs, 1, {
            langPath: path.join(process.cwd(), 'resources', 'tessdata'),
            gzip: false,
            cacheMethod: 'none'
        }));
    }
    return workers.get(langs);
}

// Sve reči sa pozicijama (piksel koordinate na slici) i tekst po redovima
export async function recognizeWords(png, langs = OCR_LANGS) {
    const job = queue.then(async () => {
        const worker = await ocrWorker(langs);
        return worker.recognize(png, {}, { blocks: true });
    });
    queue = job.catch(() => {});
    const { data } = await job;
    const words = [];
    const lines = [];
    const lineBoxes = [];
    (data.blocks || []).forEach(block => block.paragraphs.forEach(par => par.lines.forEach(line => {
        const lineText = line.words.map(w => w.text).join(' ');
        lines.push(lineText);
        line.words.forEach(word => words.push({ text: word.text, bbox: word.bbox, confidence: word.confidence, lineLen: lineText.length }));
        if (line.words.length) {
            // Red teksta sa položajem: oznaka strane potpisnika (firma ili uloga) se vezuje za potpis iznad nje
            lineBoxes.push({
                text: lineText,
                bbox: {
                    x0: Math.min(...line.words.map(w => w.bbox.x0)),
                    y0: Math.min(...line.words.map(w => w.bbox.y0)),
                    x1: Math.max(...line.words.map(w => w.bbox.x1)),
                    y1: Math.max(...line.words.map(w => w.bbox.y1))
                }
            });
        }
    })));
    return { words, lines, lineBoxes };
}

// Svetla pozadina skena (90. percentil uzorka); tamni tragovi se mere u odnosu na nju
export function backgroundLevel(gray) {
    const sample = [];
    for (let i = 0; i < gray.length; i += 37) sample.push(gray[i]);
    sample.sort((a, b) => a - b);
    return sample[Math.floor(sample.length * 0.9)];
}
