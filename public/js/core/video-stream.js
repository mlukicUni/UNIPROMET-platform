import {VideoRTC} from './video-rtc.js';

/**
 * This is example, how you can extend VideoRTC player for your app.
 * Also you can check this example: https://github.com/AlexxIT/WebRTC
 */
/**
 * Kamere koje šalju H.265 ne mogu da se prikažu u pregledačima bez podrške za H.265 (npr. stariji računari sa starom Intel grafikom).
 * Tada se tok automatski traži u obliku "<naziv>_h264": server ga pretvara u H.264 (ffmpeg), i to samo za ovog gledaoca.
 * Kamere koje već šalju H.264 se nikad ne pretvaraju. Izbor se pamti u ovoj kartici pregledača, da se sledeći put ne čeka na grešku.
 */
const H264_KEY = 'uniH264Streams';
const STREAM_RE = /src=(cam_[0-9_]+(?:~ch\d+)?_(?:main|sub))(?![a-z0-9_])/;
function readH264Set() {
    try { return new Set(JSON.parse(sessionStorage.getItem(H264_KEY) || '[]')); } catch (e) { return new Set(); }
}
function rememberH264(name) {
    try { const set = readH264Set(); set.add(name); sessionStorage.setItem(H264_KEY, JSON.stringify([...set])); } catch (e) { /* bez pamćenja */ }
}

class VideoStream extends VideoRTC {
    set src(value) {
        value = typeof value === 'string' ? value : String(value);
        const m = STREAM_RE.exec(value);
        if (m && readH264Set().has(m[1])) value = value.replace(m[0], `src=${m[1]}_h264`);
        super.src = value;
    }

    /** Kamera šalje H.265 a pregledač ga ne podržava: ponovo se povezuje na pretvoreni (H.264) tok. Vraća true ako je prebacivanje pokrenuto. */
    switchToH264() {
        const m = STREAM_RE.exec(this.wsURL || '');
        if (!m) return false;
        rememberH264(m[1]);
        this.wsURL = this.wsURL.replace(m[0], `src=${m[1]}_h264`);
        setTimeout(() => { this.ondisconnect(); this.onconnect(); }, 0);
        return true;
    }

    set divMode(value) {
        this.querySelector('.mode').innerText = value;
        this.querySelector('.status').innerText = '';
    }

    set divError(value) {
        // H.265 kamera + pregledač bez H.265: tiho prebaci na pretvoreni tok (bez prikaza greške)
        if (/codecs not matched/i.test(String(value || '')) && /H265|HEVC/i.test(String(value || '')) && this.switchToH264()) return;
        // Tačna poruka greške ide i spolja, pre filtriranja ispod (prozor pregleda kamere je prikazuje)
        this.dispatchEvent(new CustomEvent('stream-error', { detail: { source: 'server', message: String(value || '') } }));
        const state = this.querySelector('.mode').innerText;
        if (state !== 'loading') return;
        if (value && (value.includes('DESCRIBE') || value.includes('453') || value.includes('400'))) {
            this.querySelector('.status').innerText = 'Povezivanje sa NVR arhivom...';
            return;
        }
        this.querySelector('.mode').innerText = 'error';
        this.querySelector('.status').innerText = value;
    }

    destroy() {
        if (this.disconnectTID) {
            clearTimeout(this.disconnectTID);
            this.disconnectTID = 0;
        }
        this.ondisconnect();
    }

    stop() {
        this.destroy();
    }

    /**
     * Custom GUI
     */
    oninit() {
        console.debug('stream.oninit');
        super.oninit();

        this.innerHTML = `
        <style>
        video-stream {
            position: relative;
        }
        .info {
            position: absolute;
            top: 0;
            left: 0;
            right: 0;
            padding: 12px;
            color: white;
            display: flex;
            justify-content: space-between;
            pointer-events: none;
        }
        </style>
        <div class="info">
            <div class="status"></div>
            <div class="mode"></div>
        </div>
        `;

        const info = this.querySelector('.info');
        this.insertBefore(this.video, info);
    }

    onconnect() {
        console.debug('stream.onconnect');
        const result = super.onconnect();
        if (result) this.divMode = 'loading';
        return result;
    }

    ondisconnect() {
        console.debug('stream.ondisconnect');
        super.ondisconnect();
    }

    onopen() {
        console.debug('stream.onopen');
        const result = super.onopen();

        this.onmessage['stream'] = msg => {
            console.debug('stream.onmessge', msg);
            switch (msg.type) {
                case 'error':
                    this.divError = msg.value;
                    break;
                case 'mse':
                case 'hls':
                case 'mp4':
                case 'mjpeg':
                    this.divMode = msg.type.toUpperCase();
                    break;
            }
        };

        return result;
    }

    onclose() {
        console.debug('stream.onclose');
        return super.onclose();
    }

    onpcvideo(ev) {
        console.debug('stream.onpcvideo');
        super.onpcvideo(ev);

        if (this.pcState !== WebSocket.CLOSED) {
            this.divMode = 'RTC';
        }
    }
}

customElements.define('video-stream', VideoStream);
