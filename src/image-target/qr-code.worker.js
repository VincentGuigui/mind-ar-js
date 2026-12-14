// QR decoding worker (jsQR fallback of the QR scanner): the RGBA frame arrives as a
// transferable, the decoded text (or null) goes back.
import {decodeQrCode} from './qr-code-decode.js';

onmessage = (msg) => {
  const {data} = msg;
  if (data.type === 'decode') {
    let text = null;
    try {
      text = decodeQrCode(new Uint8ClampedArray(data.buffer), data.width, data.height);
    } catch (e) {
      text = null;
    }
    postMessage({type: 'decoded', requestId: data.requestId, text});
  }
};
