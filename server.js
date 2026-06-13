require('dotenv').config();
const { TelegramClient } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { NewMessage } = require('telegram/events');
const fs = require('fs').promises;
const path = require('path');
const { spawn } = require('child_process');
const http = require('http');

/* ==================== CONFIG ==================== */
const CONFIG = {
  apiId: parseInt(process.env.API_ID),
  apiHash: process.env.API_HASH,
  sessionString: process.env.SESSION_STRING || '',
  targetChannel: process.env.TARGET_CHANNEL,
  watermarkText: process.env.WATERMARK_TEXT || 'Kcgvipbot for more',
  watermarkFontPath: process.env.WATERMARK_FONT_PATH || '',
  sourceChannels: process.env.SOURCE_CHANNELS
    ? process.env.SOURCE_CHANNELS.split(',').map((s) => s.trim().replace('@', '').toLowerCase())
    : [],
  dirs: {
    downloads: path.join(__dirname, 'downloads'),
    temp: path.join(__dirname, 'temp'),
  },
};

const MAX_SIZE_BYTES = 20 * 1024 * 1024;

/* ==================== UTILS ==================== */
async function ensureDirs() {
  for (const dir of Object.values(CONFIG.dirs)) {
    await fs.mkdir(dir, { recursive: true });
  }
}

async function checkFfmpeg() {
  try {
    await new Promise((resolve, reject) => {
      const proc = spawn('ffmpeg', ['-version'], { stdio: 'ignore' });
      proc.on('close', (code) => (code === 0 ? resolve() : reject()));
      proc.on('error', reject);
    });
    console.log('✅ FFmpeg detected');
  } catch {
    console.error('❌ FFmpeg not found. Install: sudo apt update && sudo apt install ffmpeg -y');
    process.exit(1);
  }
}

async function getFontPath() {
  if (CONFIG.watermarkFontPath) {
    try {
      await fs.access(CONFIG.watermarkFontPath);
      return CONFIG.watermarkFontPath;
    } catch {
      console.warn(`⚠️ Font not found at ${CONFIG.watermarkFontPath}, trying defaults...`);
    }
  }
  const candidates = [
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
    '/usr/share/fonts/truetype/freefont/FreeSansBold.ttf',
  ];
  for (const p of candidates) {
    try {
      await fs.access(p);
      return p;
    } catch {}
  }
  throw new Error('No font found. Run: sudo apt install fonts-dejavu-core');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ==================== WATERMARK (FIXED) ==================== */
async function addWatermark(inputPath, outputPath) {
  const originalFont = await getFontPath();
  const tempFont = path.join(CONFIG.dirs.temp, 'watermark_font.ttf');
  await fs.copyFile(originalFont, tempFont);

  const words = CONFIG.watermarkText.trim().split(/\s+/);
  const mid = Math.ceil(words.length / 2);
  const line1 = words.slice(0, mid).join(' ');
  const line2 = words.slice(mid).join(' ');

  const safeFontPath = path.relative(process.cwd(), tempFont).replace(/\\/g, '/');

  const safe = (t) => t
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/,/g, '\\,');

  // FIXED: No forced padding. Just scale height to even number for H.264 compatibility
  const baseFilter = `scale=iw:-2`;

  // Position text at top and bottom of the original video
  const draw1 = line1
    ? `drawtext=text='${safe(line1)}':fontfile='${safeFontPath}':fontsize=28:fontcolor=white:borderw=3:bordercolor=black:x=(w-tw)/2:y=30`
    : '';
  const draw2 = line2
    ? `drawtext=text='${safe(line2)}':fontfile='${safeFontPath}':fontsize=28:fontcolor=white:borderw=3:bordercolor=black:x=(w-tw)/2:y=h-th-30`
    : '';

  const filters = [baseFilter, draw1, draw2].filter(Boolean).join(',');

  const args = [
    '-i', inputPath,
    '-vf', filters,
    '-c:a', 'copy',
    '-preset', 'veryfast',
    '-crf', '23',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    '-y', outputPath,
  ];

  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: 'pipe' });
    let stderr = '';
    proc.stderr.on('data', (data) => { stderr += data.toString(); });
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg exited ${code}\n${stderr}`));
    });
    proc.on('error', (err) => reject(err));
  });
}

/* ==================== QUEUE ==================== */
const queue = [];
let busy = false;

async function runQueue(client) {
  if (busy || queue.length === 0) return;
  busy = true;
  const queueSize = queue.length;
  if (queueSize > 0) console.log(`\n⏳ [Queue: ${queueSize} waiting]`);

  const { message } = queue.shift();
  try {
    await processVideo(client, message);
  } catch (err) {
    console.error('❌ Job failed:', err.message);
  }
  busy = false;
  runQueue(client);
}

/* ==================== VIDEO HANDLER ==================== */
async function processVideo(client, message) {
  const sizeBytes = message.video?.size || message.document?.size || 0;
  if (sizeBytes > MAX_SIZE_BYTES) {
    console.log(`\n⏭️  Skipped video #${message.id}: ${(sizeBytes / 1024 / 1024).toFixed(1)} MB > 20 MB limit`);
    return;
  }

  const chat = await client.getEntity(message.peerId);
  const chatTitle = chat.title || 'Channel';
  const chatUser = chat.username ? `@${chat.username}` : '';

  console.log(`\n🎬 Video from: ${chatTitle} ${chatUser}`);

  const ts = Date.now();
  const msgId = message.id;
  const ext = message.video ? '.mp4' : path.extname(message.document?.fileName || '.mp4');
  const safeExt = ext.match(/^\.\w+$/) ? ext : '.mp4';
  const base = `vid_${msgId}_${ts}`;

  const origPath = path.join(CONFIG.dirs.downloads, `${base}_orig${safeExt}`);
  const wmPath = path.join(CONFIG.dirs.temp, `${base}_wm${safeExt}`);

  try {
    console.log('⬇️  Downloading...');
    const buffer = await client.downloadMedia(message.media, {
      progressCallback: (got, total) => {
        if (total) process.stdout.write(`\r   ${((got / total) * 100).toFixed(0)}%`);
      },
    });
    await fs.writeFile(origPath, buffer);
    console.log('\n   Downloaded');

    console.log(`🎨 Watermarking with "${CONFIG.watermarkText}"...`);
    await addWatermark(origPath, wmPath);
    console.log('   Done');

    console.log('📤 Sending to target (no caption)...');
    await client.sendFile(CONFIG.targetChannel, {
      file: wmPath,
      caption: '',
      forceDocument: false,
    });
    console.log('   Sent!');

  } finally {
    await fs.unlink(origPath).catch(() => {});
    await fs.unlink(wmPath).catch(() => {});
  }
}

/* ==================== PROCESSED TRACKING ==================== */
const processedIds = new Set();
const PROCESSED_FILE = path.join(__dirname, 'processed.json');

async function loadProcessed() {
  try {
    const data = await fs.readFile(PROCESSED_FILE, 'utf8');
    JSON.parse(data).forEach(id => processedIds.add(id));
    console.log(`🗂️  Loaded ${processedIds.size} previously processed IDs`);
  } catch {
    console.log('🗂️  No processed history, starting fresh');
  }
}

async function saveProcessed() {
  await fs.writeFile(PROCESSED_FILE, JSON.stringify([...processedIds]));
}

/* ==================== CHANNEL LOGGING ==================== */
async function logAllChannels(client) {
  console.log('\n📋 SCANNING ALL YOUR CHANNELS...\n');
  try {
    const dialogs = await client.getDialogs({ limit: 200 });
    let count = 0;
    for (const dialog of dialogs) {
      if (!dialog.isChannel && !dialog.isGroup) continue;
      const chat = dialog.entity;
      if (!chat) continue;

      const uname = chat.username ? `@${chat.username}` : 'PRIVATE';
      const cid = chat.id?.toString() || '';
      const shortId = cid.replace(/^-100/, '');
      const isTarget = await isTargetChannel(chat);

      console.log(
        `${isTarget ? '🎯 TARGET' : '•'} ${chat.title || 'Unknown'} ` +
        `| ${uname} | ID: ${shortId} ` +
        `${dialog.isChannel ? '[CHANNEL]' : '[GROUP]'}`
      );
      count++;
    }
    console.log(`\n📡 Total channels/groups available: ${count}\n`);
  } catch (err) {
    console.error('❌ Could not list channels:', err.message);
  }
}

/* ==================== TARGET CHECK ==================== */
function getTargetId() {
  return CONFIG.targetChannel.toLowerCase().replace('@', '');
}

async function isTargetChannel(chat) {
  const target = getTargetId();
  const uname = (chat.username || '').toLowerCase().replace('@', '');
  const cid = chat.id?.toString() || '';
  const shortId = cid.replace(/^-100/, '');
  return uname === target || cid === target || shortId === target;
}

/* ==================== POLLING (FIXED) ==================== */
async function pollChannels(client) {
  try {
    const dialogs = await client.getDialogs({ limit: 100 });
    const now = Date.now() / 1000;
    let checked = 0;
    let found = 0;

    for (const dialog of dialogs) {
      if (!dialog.isChannel && !dialog.isGroup) continue;

      const chat = dialog.entity;
      if (!chat) continue;
      if (await isTargetChannel(chat)) continue;

      const uname = (chat.username || '').toLowerCase();
      const cid = chat.id?.toString() || '';
      const shortId = cid.replace(/^-100/, '');

      // If SOURCE_CHANNELS is set, only check those
      if (CONFIG.sourceChannels.length > 0) {
        const match = CONFIG.sourceChannels.some(
          (s) => uname === s || cid === s || shortId === s
        );
        if (!match) continue;
      }

      // SAFETY: Wait 2s between each channel to avoid FloodWait
      await sleep(2000);

      try {
        // Only check the 1 newest message
        const messages = await client.getMessages(chat, { limit: 1 });
        checked++;

        for (const msg of messages) {
          if (processedIds.has(msg.id)) continue;
          if (now - msg.date > 300) {
            processedIds.add(msg.id);
            continue;
          }

          const isVideo = !!msg.video || (msg.document && msg.document?.mimeType?.startsWith('video/'));
          if (!isVideo) {
            processedIds.add(msg.id);
            continue;
          }

          console.log(`[POLL] New video #${msg.id} in ${chat.title || uname}`);
          processedIds.add(msg.id);
          await saveProcessed();
          queue.push({ message: msg });
          runQueue(client);
          found++;
        }
      } catch (err) {
        if (err.message?.includes('FLOOD') || err.message?.includes('No workers')) {
          console.warn(`⏳ Flood wait on ${chat.title || uname}, skipping rest of this poll...`);
          break;
        }
      }
    }

    console.log(`[POLL] Checked ${checked} channels, found ${found} new videos`);

  } catch (err) {
    console.error('[POLL ERROR]', err.message);
  }
}

/* ==================== MAIN ==================== */
(async () => {
  await ensureDirs();
  await checkFfmpeg();
  await loadProcessed();

  if (!CONFIG.apiId || !CONFIG.apiHash) {
    console.error('❌ API_ID and API_HASH required');
    process.exit(1);
  }
  if (!CONFIG.sessionString) {
    console.error('❌ SESSION_STRING missing');
    process.exit(1);
  }
  if (!CONFIG.targetChannel) {
    console.error('❌ TARGET_CHANNEL missing');
    process.exit(1);
  }

  const client = new TelegramClient(
    new StringSession(CONFIG.sessionString),
    CONFIG.apiId,
    CONFIG.apiHash,
    { connectionRetries: 5 }
  );

  await client.start({ phoneNumber: async () => {} });
  console.log('🔐 Userbot connected');
  await client.getDialogs({});

  console.log(`🎯 Target: ${CONFIG.targetChannel}`);
  console.log(`📝 Watermark: "${CONFIG.watermarkText}"`);
  console.log(`📋 Sources: ${CONFIG.sourceChannels.length ? CONFIG.sourceChannels.join(', ') : 'ALL channels/groups'}`);
  console.log(`📦 Max size: 20 MB`);
  console.log('📡 Listening...\n');

  // List all channels on startup
  await logAllChannels(client);

  /* ---- EVENT HANDLER (instant, no flood risk) ---- */
  client.addEventHandler(async (event) => {
    const msg = event.message;
    if (!msg) return;
    if (msg.out) return;

    const isVideo = !!msg.video || (msg.document && msg.document?.mimeType?.startsWith('video/'));
    if (!isVideo) return;

    const peerType = msg.peerId?.className;
    if (peerType !== 'PeerChannel' && peerType !== 'PeerChat') return;
    if (processedIds.has(msg.id)) return;

    try {
      const chat = await client.getEntity(msg.peerId);
      if (await isTargetChannel(chat)) return;
    } catch { return; }

    console.log(`[EVENT] Real-time video #${msg.id}`);
    processedIds.add(msg.id);
    await saveProcessed();
    queue.push({ message: msg });
    runQueue(client);
  }, new NewMessage({}));

  /* ---- POLLING (backup, every 2 minutes) ---- */
  console.log('⏰ Polling every 2 minutes...');
  setInterval(() => pollChannels(client), 120000);
  pollChannels(client);

  /* ---- ADMIN SERVER ---- */
  const PORT = 3031;
  const server = http.createServer((req, res) => {
    if (req.url === '/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'Online',
        queueSize: queue.length,
        isProcessing: busy,
        processedCount: processedIds.size,
        sources: CONFIG.sourceChannels.length > 0 ? CONFIG.sourceChannels.join(', ') : 'ALL'
      }, null, 2));
    } else {
      res.writeHead(404);
      res.end('Not Found');
    }
  });
  server.listen(PORT, () => {
    console.log(`🌐 Admin: curl http://localhost:${PORT}/status`);
  });
})();