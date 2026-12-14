import {Controller, UI} from './index.js';

const needsDOMRefresh=document.readyState === 'complete'||document.readyState=='interactive';
AFRAME.registerSystem('mindar-image-system', {
  container: null,
  video: null,
  processingImage: false,

  init: function() {
    this.anchorEntities = [];
  },

  tick: function() {
  },

    setup: function ({ imageTargetSrc, maxTrack, showStats, uiLoading, uiScanning, uiError,
        missTolerance, warmupTolerance, filterMinCF, filterBeta, frameDetection, simThreshold,
        trackingMethod, targetRatios, maxFps, workerOffload, borderWidth, targetSignatures,
        qrCodeDetection, qrCodeInterval, qrCodeCooldown }) {
    this.imageTargetSrc = imageTargetSrc;
    this.maxTrack = maxTrack;
    this.frameDetection = frameDetection;
    this.simThreshold = simThreshold;
    this.trackingMethod = trackingMethod;
    this.targetRatios = targetRatios;
    this.maxFps = maxFps;
    this.workerOffload = workerOffload;
    this.borderWidth = borderWidth;
    this.targetSignatures = targetSignatures;
    this.qrCodeDetection = qrCodeDetection;
    this.qrCodeInterval = qrCodeInterval;
    this.qrCodeCooldown = qrCodeCooldown;
    this.filterMinCF = filterMinCF;
    this.filterBeta = filterBeta;
    this.missTolerance = missTolerance;
    this.warmupTolerance = warmupTolerance;
    this.showStats = showStats;
    this.ui = new UI({uiLoading, uiScanning, uiError});
  },

  registerAnchor: function(el, targetIndex) {
    this.anchorEntities.push({el: el, targetIndex: targetIndex});
  },

  start: function() {
    this.container = this.el.sceneEl.parentNode;

    if (this.showStats) {
      this.mainStats = new Stats();
      this.mainStats.showPanel( 0 ); // 0: fps, 1: ms, 2: mb, 3+: custom
      this.mainStats.domElement.style.cssText = 'position:absolute;top:0px;left:0px;z-index:999';
      this.container.appendChild(this.mainStats.domElement);
    }

    this.ui.showLoading();
    this._startVideo();
  },

  switchTarget: function(targetIndex) {
    this.controller.interestedTargetIndex = targetIndex;
  },

  stop: function() {
    this.pause();
    const tracks = this.video.srcObject.getTracks();
    tracks.forEach(function(track) {
      track.stop();
    });
    this.video.remove();
    this.controller.dispose();
  },

  // switch to new targets without restarting the camera: call setup() with the new settings
  // (e.g. through the mindar-image component's init()), then reload(). The camera stream and
  // its <video> are kept; the controller is rebuilt and 'arReady' is emitted again.
  reload: async function() {
    if (!this.video || !this.controller) {
      this.start();
      return;
    }
    this.controller.stopProcessVideo();
    this.controller.dispose();
    this.controller = null;
    // anchors of target entities removed from the scene since the last start
    this.anchorEntities = this.anchorEntities.filter((anchor) => anchor.el.el && anchor.el.el.isConnected);
    if (this.video.paused) await this.video.play().catch(() => {});
    await this._startAR();
  },

  unregisterAnchor: function(el) {
    this.anchorEntities = this.anchorEntities.filter((anchor) => anchor.el !== el);
  },

  pause: function(keepVideo=false) {
    if (!keepVideo) {
      this.video.pause();
    }
    this.controller.stopProcessVideo();
  },

  unpause: function() {
    this.video.play();
    this.controller.processVideo(this.video);
  },

  _startVideo: function() {
    this.video = document.createElement('video');

    this.video.setAttribute('autoplay', '');
    this.video.setAttribute('muted', '');
    this.video.setAttribute('playsinline', '');
    this.video.style.position = 'absolute'
    this.video.style.top = '0px'
    this.video.style.left = '0px'
    this.video.style.zIndex = '-2'
    this.container.appendChild(this.video);

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      // TODO: show unsupported error
      this.el.emit("arError", {error: 'VIDEO_FAIL'});
      this.ui.showCompatibility();
      return;
    }

	const selectedCamera = this._getSelectedCameraFromCookie();
	if (selectedCamera) {
		/* to trigger camera permission */
		navigator.mediaDevices.getUserMedia({audio:false,video:true}) 
		.then(stream => { 
			stream.getTracks().forEach(function(track) {
				track.stop();
			});
			return navigator.mediaDevices.enumerateDevices(); })
		.then(devices => {this._selectCamera(devices, selectedCamera)})
		.catch(n=>{
			console.log("getUserMedia error",n),this.el.emit("arError",{error:"VIDEO_FAIL"})
		});
	}
	else {
		navigator.mediaDevices.getUserMedia({audio:!1,video:{facingMode:"environment"}})
        .then(stream => this._setCameraStream(stream))
		.catch(n=>{
			console.log("getUserMedia error",n),this.el.emit("arError",{error:"VIDEO_FAIL"})
		})
	}
  },
  
  _getSelectedCameraFromCookie() {
    let name = "selected_camera=";
    let decodedCookie = decodeURIComponent(document.cookie);
    let ca = decodedCookie.split(';');
    for(let i = 0; i < ca.length; i++) {
  	let c = ca[i];
  	while (c.charAt(0) == ' ') {
  	  c = c.substring(1);
  	}
  	if (c.indexOf(name) == 0) {
  	  return c.substring(name.length, c.length);
  	}
    }
    return undefined;
  },
  
  _setCameraStream: function(stream) {
  	this.video.addEventListener("loadedmetadata",()=> {
  		this.video.setAttribute("width",this.video.videoWidth),this.video.setAttribute("height",this.video.videoHeight), this._startAR() 
  	}),
  	this.video.srcObject=stream
  },
  
  _selectCamera: function(devices, selectedCamera) {
  	let videoDevices = devices.filter((device) => 
  		(device.kind == "videoinput" && (!selectedCamera || selectedCamera == device.deviceId) 
  			&& (!device.getCapabilities || (device.getCapabilities().facingMode !== undefined && device.getCapabilities().facingMode[0] == "environment"))
  		)
  	);
  	if (videoDevices.length == 0) videoDevices = devices.filter((device) => device.kind == "videoinput");	
  	let device = videoDevices.sort((d1, d2)=>d1.label.localeCompare(d2.label))[0];
  	navigator.mediaDevices.getUserMedia({video: { deviceId: { exact: device.deviceId } }}).then(stream=>{
  		this._setCameraStream(stream)
  	})
  },
  _startAR: async function() {
    const video = this.video;
    const container = this.container;

    this.controller = new Controller({
      inputWidth: video.videoWidth,
      inputHeight: video.videoHeight,
      maxTrack: this.maxTrack,
      frameDetection: this.frameDetection,
      simThreshold: this.simThreshold,
      trackingMethod: this.trackingMethod,
      maxFps: this.maxFps,
      workerOffload: this.workerOffload,
      qrCodeDetection: this.qrCodeDetection,
      qrCodeInterval: this.qrCodeInterval,
      qrCodeCooldown: this.qrCodeCooldown,
      filterMinCF: this.filterMinCF,
      filterBeta: this.filterBeta,
      missTolerance: this.missTolerance,
      warmupTolerance: this.warmupTolerance,
      onUpdate: (data) => {
  if (data.type === 'processDone') {
	  if (this.mainStats) this.mainStats.update();
	}
	else if (data.type === 'qrCodeDetected') {
	  // emitted once per detection (then a cooldown): event.detail.data = decoded text
	  this.el.emit("qrCodeDetected", {data: data.data});
	}
	else if (data.type === 'updateMatrix') {
	  const {targetIndex, worldMatrix} = data;

	  for (let i = 0; i < this.anchorEntities.length; i++) {
	    if (this.anchorEntities[i].targetIndex === targetIndex) {
	      this.anchorEntities[i].el.updateWorldMatrix(worldMatrix, );
	    }
    }

    let isAnyVisible = this.anchorEntities.reduce((acc, entity) => {
      return acc || entity.el.el.object3D.visible;
    }, false);
    if (isAnyVisible) {
      this.ui.hideScanning();
    } else {
      this.ui.showScanning();
    }
	}
      }
    });

    this._resize();
    if (!this._resizeHandler) {
      this._resizeHandler = this._resize.bind(this);
      window.addEventListener('resize', this._resizeHandler);
    }

    let imageTargetDimensions;
    if (this.trackingMethod === 'whiteBorder') {
      // no .mind file in white-border mode: targets are declared by their expected ratios (height/width)
      const ratios = this.targetRatios.split(',').map((r) => parseFloat(r)).filter((r) => !isNaN(r) && r > 0);
      // targetSignatures: JSON array (one 27-number array per target); '' when unused
      let signatures = null;
      if (this.targetSignatures) {
        try { signatures = JSON.parse(this.targetSignatures); } catch (e) { console.warn('mindar-image: invalid targetSignatures JSON', e); }
      }
      const borderWidth = this.borderWidth > 0 ? this.borderWidth : undefined;
      ({dimensions: imageTargetDimensions} = this.controller.addWhiteBorderTargets(ratios, {borderWidth, signatures}));
    } else {
      ({dimensions: imageTargetDimensions} = await this.controller.addImageTargets(this.imageTargetSrc));
    }

    for (let i = 0; i < this.anchorEntities.length; i++) {
      const {el, targetIndex} = this.anchorEntities[i];
      if (targetIndex < imageTargetDimensions.length) {
        el.setupMarker(imageTargetDimensions[targetIndex]);
      }
    }

    await this.controller.dummyRun(this.video);
    this.el.emit("arReady");
    this.ui.hideLoading();
    this.ui.showScanning();

    this.controller.processVideo(this.video);
  },

  _resize: function() {
    const video = this.video;
    const container = this.container;

    let vw, vh; // display css width, height
    const videoRatio = video.videoWidth / video.videoHeight;
    const containerRatio = container.clientWidth / container.clientHeight;
    if (videoRatio > containerRatio) {
      vh = container.clientHeight;
      vw = vh * videoRatio;
    } else {
      vw = container.clientWidth;
      vh = vw / videoRatio;
    }

    const proj = this.controller.getProjectionMatrix();
    const fov = 2 * Math.atan(1/proj[5] / vh * container.clientHeight ) * 180 / Math.PI; // vertical fov
    const near = proj[14] / (proj[10] - 1.0);
    const far = proj[14] / (proj[10] + 1.0);
    const ratio = proj[5] / proj[0]; // (r-l) / (t-b)
    //console.log("loaded proj: ", proj, ". fov: ", fov, ". near: ", near, ". far: ", far, ". ratio: ", ratio);
    const newAspect = container.clientWidth / container.clientHeight;
    const cameraEle = container.getElementsByTagName("a-camera")[0];
    const camera = cameraEle.getObject3D('camera');
    camera.fov = fov;
    camera.aspect = newAspect;
    camera.near = near;
    camera.far = far;
    camera.updateProjectionMatrix();
    //const newCam = new AFRAME.THREE.PerspectiveCamera(fov, newRatio, near, far);
    //camera.getObject3D('camera').projectionMatrix = newCam.projectionMatrix;

    this.video.style.top = (-(vh - container.clientHeight) / 2) + "px";
    this.video.style.left = (-(vw - container.clientWidth) / 2) + "px";
    this.video.style.width = vw + "px";
    this.video.style.height = vh + "px";
  }
});

AFRAME.registerComponent('mindar-image', {
  dependencies: ['mindar-image-system'],

  schema: {
    imageTargetSrc: {type: 'string'},
    maxTrack: {type: 'int', default: 1},
    frameDetection: {
      default: "{ top: 0, right: 0, bottom: 0, left: 0 }",
        parse: function (value) {
        if (typeof value == "string")
          return JSON.parse(value.replace(/(['"])?([a-z0-9A-Z_]+)(['"])?:/g, '"$2": '));
        else
          return value;
      },
      stringify: function (value) {
        return JSON.stringify(value);
      }
      },
    simThreshold: { type: 'number', default: -1 },
    trackingMethod: {type: 'string', default: 'features'}, // 'features' (compiled .mind) or 'whiteBorder' (white contour quad)
    targetRatios: {type: 'string', default: ''}, // whiteBorder only: comma-separated height/width ratio per target
    maxFps: {type: 'number', default: -1}, // whiteBorder only: target tracking frame rate (default 30); runtime governor may throttle below it
    workerOffload: {type: 'boolean', default: false}, // whiteBorder only: run the pixel stage in a worker (keeps the render thread free)
    borderWidth: {type: 'number', default: -1}, // whiteBorder only: white-frame thickness as a fraction of the card side (<=0 = default)
    targetSignatures: {type: 'string', default: ''}, // whiteBorder only: JSON array of 27-number content signatures, one per target
    qrCodeDetection: {type: 'boolean', default: false}, // scan the camera frame for QR codes; emits 'qrCodeDetected' {data} once per code
    qrCodeInterval: {type: 'number', default: 2000}, // ms between two QR scans
    qrCodeCooldown: {type: 'number', default: 10000}, // ms without QR scanning after a detection
    filterMinCF: {type: 'number', default: -1},
    filterBeta: {type: 'number', default: -1},
    missTolerance: {type: 'int', default: -1},
    warmupTolerance: {type: 'int', default: -1},
    showStats: {type: 'boolean', default: false},
    autoStart: {type: 'boolean', default: true},
    uiLoading: {type: 'string', default: 'yes'},
    uiScanning: {type: 'string', default: 'yes'},
    uiError: {type: 'string', default: 'yes'},
    },

  init: function() {
    const arSystem = this.el.sceneEl.systems['mindar-image-system'];

    arSystem.setup({
      imageTargetSrc: this.data.imageTargetSrc, 
      maxTrack: this.data.maxTrack,
      frameDetection: this.data.frameDetection,
      simThreshold: this.data.simThreshold,
      trackingMethod: this.data.trackingMethod,
      targetRatios: this.data.targetRatios,
      maxFps: this.data.maxFps,
      workerOffload: this.data.workerOffload,
      borderWidth: this.data.borderWidth,
      targetSignatures: this.data.targetSignatures,
      qrCodeDetection: this.data.qrCodeDetection,
      qrCodeInterval: this.data.qrCodeInterval,
      qrCodeCooldown: this.data.qrCodeCooldown,
      filterMinCF: this.data.filterMinCF === -1? null: this.data.filterMinCF,
      filterBeta: this.data.filterBeta === -1? null: this.data.filterBeta,
      missTolerance: this.data.missTolerance === -1? null: this.data.missTolerance,
      warmupTolerance: this.data.warmupTolerance === -1? null: this.data.warmupTolerance,
      showStats: this.data.showStats,
      uiLoading: this.data.uiLoading,
      uiScanning: this.data.uiScanning,
      uiError: this.data.uiError,
    });
    if (this.data.autoStart) {
      this.el.sceneEl.addEventListener('renderstart', () => {
        arSystem.start();
      });
    }
  },  
  remove: function () {
    const arSystem = this.el.sceneEl.systems['mindar-image-system'];
    arSystem.stop();
  }
});

AFRAME.registerComponent('mindar-image-target', {
  dependencies: ['mindar-image-system'],

  schema: {
    targetIndex: {type: 'number'},
  },

  postMatrix: null, // rescale the anchor to make width of 1 unit = physical width of card

  init: function() {
    const arSystem = this.el.sceneEl.systems['mindar-image-system'];
    arSystem.registerAnchor(this, this.data.targetIndex);

    this.invisibleMatrix = new AFRAME.THREE.Matrix4().set(0,0,0,0, 0,0,0,0, 0,0,0,0, 0,0,0,0);

    const root = this.el.object3D;
    root.visible = false;
    root.matrixAutoUpdate = false;

    root.matrix = this.invisibleMatrix;
  },

  remove: function() {
    const arSystem = this.el.sceneEl.systems['mindar-image-system'];
    if (arSystem) arSystem.unregisterAnchor(this);
  },

  setupMarker([markerWidth, markerHeight]) {
    const position = new AFRAME.THREE.Vector3();
    const quaternion = new AFRAME.THREE.Quaternion();
    const scale = new AFRAME.THREE.Vector3();
    position.x = markerWidth / 2;
    position.y = markerWidth / 2 + (markerHeight - markerWidth) / 2;
    scale.x = markerWidth;
    scale.y = markerWidth;
    scale.z = markerWidth;
    this.postMatrix = new AFRAME.THREE.Matrix4();
    this.postMatrix.compose(position, quaternion, scale);
  },

  updateWorldMatrix(worldMatrix) {
    if (this.postMatrix === null) return; // registered after the last start (targets being switched)
    this.el.emit("targetUpdate");
    if (!this.el.object3D.visible && worldMatrix !== null) {
      this.el.emit("targetFound");
    } else if (this.el.object3D.visible && worldMatrix === null) {
      this.el.emit("targetLost");
    }

    this.el.object3D.visible = worldMatrix !== null;
    if (worldMatrix === null) {
      this.el.object3D.matrix = this.invisibleMatrix;
      return;
    }
    var m = new AFRAME.THREE.Matrix4();
    m.elements = worldMatrix;
    m.multiply(this.postMatrix);
    this.el.object3D.matrix = m;
  }
});
/*
This is a hack.
If the user's browser has cached A-Frame,
then A-Frame will process the webpage *before* the system and components get registered.
Resulting in a blank page. This happens because module loading is deferred. 
*/
/* if(needsDOMRefresh){
  console.log("mindar-face-aframe::Refreshing DOM...")
  document.body.innerHTML=document.body.innerHTML;
} */
