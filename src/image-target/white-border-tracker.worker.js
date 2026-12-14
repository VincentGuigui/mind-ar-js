// Offload worker for the white-border tracker (workerOffload option): runs the heavy pixel
// stage (white balance + multi-level components + edge refinement) off the main thread so a slow
// frame never janks the render loop. The RGBA buffer arrives as a transferable, quads go
// back in analysis coords (the main thread maps them to input coords).

import {detectQuads} from './white-border-pixels.js';

onmessage = (msg) => {
  const {data} = msg;
  if (data.type === 'detect') {
    const rgba = new Uint8ClampedArray(data.buffer);
    const quads = detectQuads(rgba, data.width, data.height, {hints: data.hints || null});
    postMessage({type: 'detectDone', requestId: data.requestId, quads});
  }
};
