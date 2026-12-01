// LEAVE A MESSAGE, HEAR A MESSAGE (with IndexedDB browser storage + Back button)
// Works with any version of p5.js (no p5.sound required).

let mediaRecorder;          // records mic audio directly into a Blob
let audioChunks = [];       // temporary chunks while recording
let micStream;              // browser microphone stream
let db;                     // IndexedDB database connection
let isDbReady = false;

// ---- microphone visualizer (Web Audio API, no p5.sound needed) ----
let audioCtx = null;        // audio context used only for analysing the mic level
let analyser = null;
let micSource = null;
let freqData = null;
const BAR_COUNT = 48;                         // bars around the microphone icon
let barLevels = new Array(BAR_COUNT / 2 + 1).fill(0); // smoothed level per bar (mirrored left/right)

let messages = [];          // stores database IDs
let lastRecorded = -1;      // index in `messages` of the message just left
let state = 'LEAVE';
let endStart = 0;
let demoPlayEnd = 0;
let notice = '';
let noticeUntil = 0;

const ICON_R = 110;
const END_SCREEN_MS = 6000;

// Set to false to use real microphone + IndexedDB storage
const DEMO_MODE = false;
const DEMO_PLAY_MS = 3000;

const BG = '#f4efe4';
const INK = '#2b2b2b';
const ACCENT = '#f2b134';

function getCanvasSize() {
  const holder = document.getElementById('sketch-holder');
  if (holder) return [holder.clientWidth, holder.clientHeight];
  return [windowWidth, windowHeight];
}

function getBackButtonBounds() {
  return {
    x: width / 2,
    y: height / 2 + 115,
    w: 170,
    h: 48
  };
}

function setup() {
  const [w, h] = getCanvasSize();
  const cnv = createCanvas(w, h);
  if (document.getElementById('sketch-holder')) cnv.parent('sketch-holder');

  if (!DEMO_MODE) {
    initDatabase();
  }

  textFont('Georgia');
  textAlign(CENTER, CENTER);
}

function draw() {
  background(BG);

  const cx = width / 2;
  const cy = height / 2 - 20;

  push();
  translate(cx, cy);
  if (state === 'LEAVE') {
    drawMic(1, false);
  } else if (state === 'RECORDING') {
    const pulse = 1 + 0.03 * sin(frameCount * 0.15);
    updateLevels();
    drawVisualizer();      // drawn first so the mic sits on top
    drawMic(pulse, true);
  } else if (state === 'HEAR') {
    drawHeadphones(1, true);
  } else if (state === 'PLAYING') {
    const pulse = 1 + 0.04 * sin(frameCount * 0.2);
    drawHeadphones(pulse, true);
    if (DEMO_MODE && millis() > demoPlayEnd) goToEnd();
  } else if (state === 'END') {
    if (millis() - endStart > END_SCREEN_MS) state = 'LEAVE';
  }
  pop();

  drawPrompt(cx, cy + ICON_R * 1.9);

  if (DEMO_MODE) {
    noStroke();
    fill(150);
    textSize(14);
    textAlign(LEFT, BOTTOM);
    text('DEMO MODE: interface only, nothing is recorded', 16, height - 12);
    textAlign(CENTER, CENTER);
  }
}

// ------------------------------------------------------------------
// INTERACTION
// ------------------------------------------------------------------
function mousePressed() {
  if (mouseX < 0 || mouseX > width || mouseY < 0 || mouseY > height) return;

  // Handle "back" button click on the END screen
  if (state === 'END') {
    const btn = getBackButtonBounds();
    if (
      mouseX >= btn.x - btn.w / 2 &&
      mouseX <= btn.x + btn.w / 2 &&
      mouseY >= btn.y - btn.h / 2 &&
      mouseY <= btn.y + btn.h / 2
    ) {
      state = 'LEAVE';
    }
    return;
  }

  if (dist(mouseX, mouseY, width / 2, height / 2 - 20) > ICON_R * 1.3) return;

  if (!DEMO_MODE && !isDbReady) {
    showNotice('Database still loading (or blocked by browser iframe).');
    console.log('Blocked: isDbReady is false');
    return;
  }

  if (state === 'LEAVE') startRecording();
  else if (state === 'RECORDING') stopRecording();
  else if (state === 'HEAR') playRandomMessage();
}

async function startRecording() {
  barLevels.fill(0);

  if (DEMO_MODE) {
    state = 'RECORDING';
    return;
  }

  // Create the audio context right away, inside the click, so the browser allows it
  try {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  } catch (e) {
    audioCtx = null;
  }

  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    audioChunks = [];
    mediaRecorder = new MediaRecorder(micStream);

    mediaRecorder.ondataavailable = (event) => {
      if (event.data.size > 0) audioChunks.push(event.data);
    };

    mediaRecorder.onstop = () => {
      const audioBlob = new Blob(audioChunks, { type: mediaRecorder.mimeType });
      micStream.getTracks().forEach((track) => track.stop());
      saveMessageToDB(audioBlob);
    };

    startAnalyser(micStream);
    mediaRecorder.start();
    state = 'RECORDING';
  } catch (err) {
    console.error('Mic error:', err);
    stopAnalyser();
    showNotice('Microphone access is needed (try opening in Present mode).');
  }
}

function stopRecording() {
  if (state !== 'RECORDING') return;
  if (DEMO_MODE) {
    state = 'HEAR';
    return;
  }
  mediaRecorder.stop();
  stopAnalyser();
  state = 'HEAR';
}

function playRandomMessage() {
  if (DEMO_MODE) {
    demoPlayEnd = millis() + DEMO_PLAY_MS;
    state = 'PLAYING';
    return;
  }

  const options = [];
  for (let i = 0; i < messages.length; i++) {
    if (i !== lastRecorded) options.push(i);
  }

  if (options.length === 0) {
    showNotice("You're the first one here! Your message is waiting for the next person.");
    state = 'LEAVE';
    return;
  }

  const pickIndex = random(options);
  const dbId = messages[pickIndex];
  state = 'PLAYING';

  getMessageFromDB(dbId, (audioBlob) => {
    const tempUrl = URL.createObjectURL(audioBlob);
    const audio = new Audio(tempUrl);

    audio.onended = () => {
      URL.revokeObjectURL(tempUrl);
      goToEnd();
    };

    audio.onerror = () => {
      URL.revokeObjectURL(tempUrl);
      showNotice('Could not play that message.');
      goToEnd();
    };

    audio.play().catch((err) => {
      console.error('Playback error:', err);
      showNotice('Playback blocked by browser.');
      goToEnd();
    });
  });
}

function goToEnd() {
  endStart = millis();
  state = 'END';
}

function showNotice(msg) {
  notice = msg;
  noticeUntil = millis() + 4000;
}

// ------------------------------------------------------------------
// MICROPHONE VISUALIZER
// ------------------------------------------------------------------
function startAnalyser(stream) {
  if (!audioCtx) return;
  try {
    if (audioCtx.state === 'suspended') audioCtx.resume();
    micSource = audioCtx.createMediaStreamSource(stream);
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.7;
    freqData = new Uint8Array(analyser.frequencyBinCount);
    micSource.connect(analyser); // not connected to speakers, so no feedback
  } catch (e) {
    console.error('Visualizer unavailable:', e);
    analyser = null;
  }
}

function stopAnalyser() {
  try {
    if (micSource) micSource.disconnect();
    if (audioCtx) audioCtx.close();
  } catch (e) {}
  micSource = null;
  analyser = null;
  audioCtx = null;
}

// Update the smoothed height of each bar from the live mic (or fake data in demo mode)
function updateLevels() {
  if (analyser) analyser.getByteFrequencyData(freqData);

  for (let m = 0; m < barLevels.length; m++) {
    let raw = 0;
    if (DEMO_MODE) {
      raw = noise(m * 0.3, frameCount * 0.05) * (0.4 + 0.6 * noise(frameCount * 0.02 + 100));
    } else if (analyser) {
      // use the lower-to-mid bins, where the human voice lives
      const bin = floor(map(m, 0, barLevels.length - 1, 1, 40));
      raw = constrain((freqData[bin] / 255) * 1.6, 0, 1);
    }
    barLevels[m] = lerp(barLevels[m], raw, 0.35);
  }
}

// Bars radiate out from the microphone, mirrored left and right
function drawVisualizer() {
  const innerR = 125;
  const maxLen = 50;
  const minLen = 5; // small resting length so it always looks "live"

  push();
  stroke(ACCENT);
  strokeWeight(7);
  strokeCap(ROUND);
  for (let i = 0; i < BAR_COUNT; i++) {
    const m = min(i, BAR_COUNT - i);        // mirror around the vertical axis
    const len = minLen + barLevels[m] * (maxLen - minLen);
    const a = (TWO_PI * i) / BAR_COUNT - HALF_PI;
    line(cos(a) * innerR, sin(a) * innerR,
         cos(a) * (innerR + len), sin(a) * (innerR + len));
  }
  pop();
}

// ------------------------------------------------------------------
// INDEXEDDB STORAGE HELPERS
// ------------------------------------------------------------------
function initDatabase() {
  const request = indexedDB.open('PositiveMessagesDB', 1);

  request.onupgradeneeded = (event) => {
    const database = event.target.result;
    if (!database.objectStoreNames.contains('recordings')) {
      database.createObjectStore('recordings', { autoIncrement: true });
    }
  };

  request.onsuccess = (event) => {
    db = event.target.result;
    const tx = db.transaction('recordings', 'readonly');
    const store = tx.objectStore('recordings');
    const keysRequest = store.getAllKeys();

    keysRequest.onsuccess = () => {
      messages = keysRequest.result;
      isDbReady = true;
    };
  };

  request.onerror = (event) => {
    console.error('IndexedDB error:', event.target.error);
    showNotice('Database blocked—try opening in Present / Fullscreen mode!');
  };
}

function saveMessageToDB(audioBlob) {
  const tx = db.transaction('recordings', 'readwrite');
  const store = tx.objectStore('recordings');
  const addRequest = store.add(audioBlob);

  addRequest.onsuccess = (event) => {
    const newId = event.target.result;
    messages.push(newId);
    lastRecorded = messages.length - 1;
  };
}

function getMessageFromDB(id, callback) {
  const tx = db.transaction('recordings', 'readonly');
  const store = tx.objectStore('recordings');
  const getRequest = store.get(id);

  getRequest.onsuccess = () => {
    if (getRequest.result) callback(getRequest.result);
  };
}

// ------------------------------------------------------------------
// DRAWING
// ------------------------------------------------------------------
function drawMic(s, active) {
  scale(s);
  stroke(INK);
  strokeWeight(6);
  strokeJoin(ROUND);
  noFill();
  if (active) fill(ACCENT);
  rect(-35, -90, 70, 110, 35);
  noFill();
  arc(0, -10, 130, 110, 0.1, PI - 0.1);
  line(0, 45, 0, 90);
  line(-35, 90, 35, 90);
  strokeWeight(4);
  line(-20, -60, 20, -60);
  line(-20, -40, 20, -40);
  line(-20, -20, 20, -20);
}

function drawHeadphones(s, lit) {
  scale(s);
  if (lit) {
    drawingContext.shadowColor = ACCENT;
    drawingContext.shadowBlur = 40;
  }
  stroke(INK);
  strokeWeight(6);
  noFill();
  arc(0, 10, 220, 240, PI, TWO_PI);
  fill(lit ? ACCENT : INK);
  rect(-125, 0, 50, 85, 22);
  rect(75, 0, 50, 85, 22);
  drawingContext.shadowBlur = 0;
}

function drawPrompt(x, y) {
  noStroke();
  fill(INK);

  if (state === 'END') {
    textSize(30);
    text('We Hope You Have a Nice Day', width / 2, height / 2 + 30);

    const btn = getBackButtonBounds();
    const isHover =
      mouseX >= btn.x - btn.w / 2 &&
      mouseX <= btn.x + btn.w / 2 &&
      mouseY >= btn.y - btn.h / 2 &&
      mouseY <= btn.y + btn.h / 2;

    rectMode(CENTER);
    stroke(INK);
    strokeWeight(3);
    fill(isHover ? ACCENT : BG);
    rect(btn.x, btn.y, btn.w, btn.h, 24);

    noStroke();
    fill(INK);
    textSize(20);
    text('back', btn.x, btn.y - 2);
    rectMode(CORNER);
    return;
  }

  textSize(34);
  let label = '';
  if (state === 'LEAVE') label = 'leave a positive message';
  if (state === 'RECORDING') label = 'recording... click to finish';
  if (state === 'HEAR') label = 'hear a message';
  if (state === 'PLAYING') label = 'listening...';
  text(label, x, y);

  if (millis() < noticeUntil) {
    textSize(20);
    fill(120);
    text(notice, x, y + 50);
  }
}

function windowResized() {
  const [w, h] = getCanvasSize();
  resizeCanvas(w, h);
}