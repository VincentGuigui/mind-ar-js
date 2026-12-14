// Optional QR code detection alongside image tracking (qrCodeDetection option).
//
// Every `interval` ms the scanner grabs the current camera frame and looks for a QR code. When
// one is decoded, its text is reported ONCE through `onDetect(text)` and scanning pauses for
// `cooldown` ms (so a code held in view is not reported again and again), then resumes.
//
// Decoding uses the native BarcodeDetector when the browser has it with QR support (fast, off
// the main thread, full camera resolution); otherwise jsQR runs in an inline worker on a
// downscaled copy of the frame, so a scan never blocks tracking or rendering. Scanning is
// independent of the tracking loop and of the tracking method (features or whiteBorder).

export const DEFAULT_QR_CODE_INTERVAL = 2000; // ms between two scans
export const DEFAULT_QR_CODE_COOLDOWN = 10000; // ms without scanning after a detection
// largest side of the frame copy decoded by the jsQR fallback: a QR printed on a card a few cm
// wide must keep enough pixels per module at arm's length
const FALLBACK_MAX_SIZE = 960;

// pure scheduling state: when is the next scan due, given what the last scan returned.
// Kept separate from timers and decoders so it can be unit-tested with a fake clock.
export class QrCodeSchedule {
  constructor({interval = DEFAULT_QR_CODE_INTERVAL, cooldown = DEFAULT_QR_CODE_COOLDOWN} = {}) {
    this.interval = interval > 0 ? interval : DEFAULT_QR_CODE_INTERVAL;
    this.cooldown = cooldown >= 0 ? cooldown : DEFAULT_QR_CODE_COOLDOWN;
    this.nextDue = 0;
  }

  isDue(now) {
    return now >= this.nextDue;
  }

  // record a scan finished at `now`; returns the text to report (once) or null
  record(now, text) {
    if (typeof text === 'string' && text.length > 0) {
      this.nextDue = now + this.cooldown;
      return text;
    }
    this.nextDue = now + this.interval;
    return null;
  }
}

export class QrCodeScanner {
  // onDetect(text): called once per detection. createWorker: optional factory of the jsQR
  // fallback worker (the Controller passes the Vite inline worker); decode: optional override
  // (tests, or a custom decoder).
  constructor({interval, cooldown, onDetect = null, createWorker = null, decode = null} = {}) {
    this.schedule = new QrCodeSchedule({interval, cooldown});
    this.onDetect = onDetect;
    this.createWorker = createWorker;
    this.decodeOverride = decode;
    this.running = false;
    this.timer = null;
    this.busy = false;
    this.detector = undefined; // undefined = not probed yet, null = unavailable
    this.worker = null;
    this.workerRequestId = 0;
    this.workerPending = null;
    this.canvas = null;
    this.context = null;
  }

  start(input) {
    if (this.running) return;
    this.running = true;
    this.input = input;
    this.schedule.nextDue = 0;
    this._loop();
  }

  stop() {
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  dispose() {
    this.stop();
    if (this.worker !== null) {
      this.worker.terminate();
      this.worker = null;
    }
  }

  _loop() {
    if (!this.running) return;
    const now = performance.now();
    const hidden = typeof document !== 'undefined' && document.hidden;
    if (!this.busy && !hidden && this.schedule.isDue(now)) {
      this.busy = true;
      this.scan(this.input).then((text) => {
        this.busy = false;
        if (!this.running) return;
        const reported = this.schedule.record(performance.now(), text);
        if (reported !== null && this.onDetect) this.onDetect(reported);
      }, () => {
        this.busy = false;
        this.schedule.record(performance.now(), null);
      });
    }
    // poll a few times per interval: cheap, and resumes promptly after a hidden tab
    const wait = Math.max(100, Math.min(500, this.schedule.nextDue - now));
    this.timer = setTimeout(() => this._loop(), wait);
  }

  // decode the current frame of `input` (video, canvas or image). Resolves to the text or null.
  async scan(input) {
    if (this.decodeOverride) return this.decodeOverride(input);
    const detector = await this._getDetector();
    if (detector !== null) {
      try {
        const codes = await detector.detect(input);
        return codes.length > 0 && codes[0].rawValue ? codes[0].rawValue : null;
      } catch (e) {
        // e.g. video not ready yet: fall through to the jsQR path for this frame
      }
    }
    const frame = this._grab(input);
    if (frame === null) return null;
    return this._decodeFallback(frame);
  }

  async _getDetector() {
    if (this.detector !== undefined) return this.detector;
    this.detector = null;
    try {
      if (typeof BarcodeDetector !== 'undefined') {
        const formats = await BarcodeDetector.getSupportedFormats();
        if (formats.includes('qr_code')) this.detector = new BarcodeDetector({formats: ['qr_code']});
      }
    } catch (e) {
      this.detector = null;
    }
    return this.detector;
  }

  _grab(input) {
    const sw = input.videoWidth || input.naturalWidth || input.width;
    const sh = input.videoHeight || input.naturalHeight || input.height;
    if (!sw || !sh) return null;
    const scale = Math.min(1, FALLBACK_MAX_SIZE / Math.max(sw, sh));
    const w = Math.round(sw * scale), h = Math.round(sh * scale);
    if (this.canvas === null) {
      this.canvas = document.createElement('canvas');
      this.context = this.canvas.getContext('2d', {willReadFrequently: true});
    }
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.context.drawImage(input, 0, 0, w, h);
    const {data} = this.context.getImageData(0, 0, w, h);
    return {data, width: w, height: h};
  }

  async _decodeFallback({data, width, height}) {
    if (this.worker === null && this.createWorker !== null) {
      try {
        this.worker = this.createWorker();
        this.worker.onmessage = (msg) => {
          if (this.workerPending !== null && msg.data.requestId === this.workerRequestId) {
            const resolve = this.workerPending;
            this.workerPending = null;
            resolve(msg.data.text);
          }
        };
      } catch (e) {
        this.createWorker = null; // no workers here
      }
    }
    if (this.worker !== null) {
      return new Promise((resolve) => {
        this.workerRequestId++;
        this.workerPending = resolve;
        this.worker.postMessage({type: 'decode', requestId: this.workerRequestId, buffer: data.buffer, width, height},
          [data.buffer]);
      });
    }
    return null; // no worker available: the jsQR fallback is worker-only (keeps it out of the main bundle)
  }
}
