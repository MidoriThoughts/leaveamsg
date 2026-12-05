const SUPABASE_URL = 'https://yehfwdmylegkkftmdeyv.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_B5Ap-g1dXFSTi0ElxSN9nQ_LRkZM9Jf';
let supabaseClient = null;

(function bootstrap() {
  const host = 'https://' + 'cdn.jsdelivr.net';
  const p5Script = document.createElement('script');
  p5Script.src = host + '/npm/p5@2.4.0/lib/p5.js';

  const sbScript = document.createElement('script');
  sbScript.src = host + '/npm/@supabase/supabase-js@2';

  let loaded = 0;
  function onScriptLoad() {
    loaded++;
    if (loaded === 2) {
      supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
      new p5(); // Starts p5.js now that both libraries and setup/draw are ready!
    }
  }

  p5Script.onload = onScriptLoad;
  sbScript.onload = onScriptLoad;
  document.head.appendChild(p5Script);
  document.head.appendChild(sbScript);
})();

let currentAudio = null;          // holds the active HTML5 Audio object
let currentAudioDuration = 0;     // fallback duration from Supabase (in seconds)

const BUCKET_NAME = 'voice-messages';
const TABLE_NAME = 'messages';

let mediaRecorder;
let audioChunks = [];
let micStream;
let isDbReady = false;
let recordStartTime = 0;

// ---- microphone visualizer (Web Audio API, no p5.sound needed) ----
let audioCtx = null;        // audio context used only for analysing the mic level
let analyser = null;
let micSource = null;
let freqData = null;
const BAR_COUNT = 48;                         // bars around the microphone icon
let barLevels = new Array(BAR_COUNT / 2 + 1).fill(0); // smoothed level per bar (mirrored left/right)

let messages = [];          // stores message objects { id, audio_url }
let lastRecordedId = null;  // UUID of the message just left
let state = 'LEAVE';
let endStart = 0;
let demoPlayEnd = 0;
let notice = '';
let noticeUntil = 0;

const ICON_R = 110;
const END_SCREEN_MS = 6000;

// Set to false to use real microphone + Supabase storage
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

  textFont('Georgia');
  textAlign(CENTER, CENTER);

  if (!DEMO_MODE) {
    initDatabase();
  }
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

    mediaRecorder.onstop = async () => {
      const durationSec = Math.max(1, Math.round((millis() - recordStartTime) / 1000));
      const audioBlob = new Blob(audioChunks, { type: mediaRecorder.mimeType });
      micStream.getTracks().forEach((track) => track.stop());
      await saveMessageToSupabase(audioBlob, durationSec);
    };

    startAnalyser(micStream);
    mediaRecorder.start();
    recordStartTime = millis();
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

async function playRandomMessage() {
  if (DEMO_MODE) {
    demoPlayEnd = millis() + DEMO_PLAY_MS;
    currentAudioDuration = DEMO_PLAY_MS / 1000;
    state = 'PLAYING';
    return;
  }

  // 1. Create the Audio object IMMEDIATELY inside the click so the browser never blocks it
  const audio = new Audio();
  currentAudio = audio;

  // 2. Fetch active messages from Supabase
  const { data } = await supabaseClient
    .from(TABLE_NAME)
    .select('id, audio_url, duration_seconds')
    .eq('is_active', true);

  if (data) messages = data;

  const options = messages.filter((msg) => msg.id !== lastRecordedId && msg.audio_url);

  if (options.length === 0) {
    currentAudio = null;
    showNotice("You're the first one here! Your message is waiting for the next person.");
    state = 'LEAVE';
    return;
  }

  // Helper to try playing a message, and automatically try another if one is broken/404
  function tryPlayFrom(remainingOptions) {
    if (remainingOptions.length === 0) {
      currentAudio = null;
      showNotice('No playable messages available yet.');
      state = 'LEAVE';
      return;
    }

    const picked = random(remainingOptions);
    currentAudioDuration = picked.duration_seconds || 0;
    state = 'PLAYING';

    audio.src = picked.audio_url;

    audio.onended = () => {
      currentAudio = null;
      goToEnd();
    };

    audio.onerror = () => {
      console.warn('Skipping broken audio file:', picked.audio_url);
      const nextOptions = remainingOptions.filter((m) => m.id !== picked.id);
      tryPlayFrom(nextOptions);
    };

    audio.play().catch((err) => {
      console.warn('Playback issue, trying next:', err);
      const nextOptions = remainingOptions.filter((m) => m.id !== picked.id);
      tryPlayFrom(nextOptions);
    });
  }

  tryPlayFrom(options);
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
async function initDatabase() {
  const { data, error } = await supabaseClient
    .from(TABLE_NAME)
    .select('id, audio_url')
    .eq('is_active', true);

  if (error) {
    console.error('Supabase load error:', error);
    showNotice('Could not connect to database.');
    return;
  }

  messages = data || [];
  isDbReady = true;
}


async function saveMessageToSupabase(audioBlob, durationSec) {
  showNotice('Saving your message...');

  const ext = audioBlob.type.includes('mp4') ? 'mp4' : 'webm';
  const fileName = `msg_${Date.now()}_${Math.floor(random(10000))}.${ext}`

  const { error: uploadError } = await supabaseClient.storage.from(BUCKET_NAME).upload(fileName, audioBlob, {
    contentType: audioBlob.type || 'audio/webm'
  });
    
  if (uploadError) {
    console.error('Storage upload error', uploadError);
    showNotice('Failed to upload audio.');
    return;
  }

  const {data: urlData } = supabaseClient.storage.from(BUCKET_NAME).getPublicUrl(fileName);
  const publicAudioUrl = urlData.publicUrl;

  const { data, error: dbError } = await supabaseClient.from(TABLE_NAME).insert([
    {
      audio_url: publicAudioUrl,
      duration_seconds: durationSec,
      is_active: true
    }
  ])
  .select()
  .single();

  if (dbError) {
    console.error('Database insert error:', dbError);
    showNotice('Failed to save message record.');
    return;
  }

  messages.push(data);
  lastRecordedId = data.id;
  notice = '';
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
function formatTime(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const mins = floor(sec / 60);
  const secs = floor(sec % 60);
  return `${mins}:${nf(secs, 2)}`;
}

function drawPlaybackTimeline(x, y) {
  let elapsed = 0;
  let total = currentAudioDuration;

  if (DEMO_MODE) {
    elapsed = constrain((DEMO_PLAY_MS - (demoPlayEnd - millis())) / 1000, 0, total);
  } else if (currentAudio) {
    elapsed = currentAudio.currentTime || 0;
    if (isFinite(currentAudio.duration) && currentAudio.duration > 0) {
      total = currentAudio.duration;
    }
  }

  const progress = total > 0 ? constrain(elapsed / total, 0, 1) : 0;
  const barW = 240;
  const barH = 8;

  push();
  // Background track
  rectMode(CENTER);
  noStroke();
  fill(43, 43, 43, 40);
  rect(x, y, barW, barH, barH / 2);

  // Filled gold progress bar
  rectMode(CORNER);
  fill(ACCENT);
  const fillW = max(barH, barW * progress);
  if (progress > 0) {
    rect(x - barW / 2, y - barH / 2, fillW, barH, barH / 2);
  }

  // Time labels (e.g. "0:03 / 0:10")
  fill(120);
  textSize(16);
  text(`${formatTime(elapsed)} / ${formatTime(total)}`, x, y + 26);
  pop();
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

  if (state === 'PLAYING') {
    drawPlaybackTimeline(x, y + 48);
  }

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

function getCanvasSize() {
  const holder = document.getElementById('sketch-holder');
  if (holder) return [holder.clientWidth, holder.clientHeight];
  return [windowWidth, windowHeight];
}
