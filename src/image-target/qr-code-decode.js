// QR decoding of an RGBA frame with jsQR (pure JS). Used by the QR scanner's fallback worker
// (browsers without a native BarcodeDetector) and by the tests.
import jsQR from 'jsqr';

export const decodeQrCode = (rgba, width, height) => {
  const data = rgba instanceof Uint8ClampedArray ? rgba : new Uint8ClampedArray(rgba.buffer || rgba);
  // camera frames: dark modules on light paper; also try inverted once (dark-mode screens)
  const code = jsQR(data, width, height, {inversionAttempts: 'attemptBoth'});
  return code && code.data ? code.data : null;
};
