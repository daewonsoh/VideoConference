const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const Database = require('better-sqlite3');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const multer = require('multer');

// ─── Directory setup ───
const dataDir = path.join(__dirname, 'data');
const audioDir = path.join(dataDir, 'audio');
const tmpDir = path.join(dataDir, 'tmp');
const minutesDir = path.join(dataDir, 'minutes');
const presDir = path.join(dataDir, 'presentation');

fs.mkdirSync(audioDir, { recursive: true });
fs.mkdirSync(tmpDir, { recursive: true });
fs.mkdirSync(minutesDir, { recursive: true });
fs.mkdirSync(presDir, { recursive: true });

// ─── SQLite database ───
const db = new Database(path.join(dataDir, 'chat.db'));
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 3000');

db.exec(`
  CREATE TABLE IF NOT EXISTS chat_messages (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    user_id TEXT,
    user_name TEXT NOT NULL,
    message TEXT NOT NULL,
    type TEXT NOT NULL,
    duration INTEGER NOT NULL,
    timestamp TEXT NOT NULL,
    transcript TEXT,
    audio_path TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_chat_room_time
    ON chat_messages (room_id, timestamp);
`);

const insertChatStmt = db.prepare(`
  INSERT INTO chat_messages
  (id, room_id, user_id, user_name, message, type, duration, timestamp, transcript, audio_path)
  VALUES (@id, @room_id, @user_id, @user_name, @message, @type, @duration, @timestamp, @transcript, @audio_path)
`);

const selectChatByRoomStmt = db.prepare(`
  SELECT id, room_id AS roomId, user_id AS userId, user_name AS userName,
         message, type, duration, timestamp, transcript, audio_path AS audioUrl
  FROM chat_messages
  WHERE room_id = ?
  ORDER BY timestamp ASC
`);

const deleteChatByRoomStmt = db.prepare(`
  DELETE FROM chat_messages WHERE room_id = ?
`);

const listRoomsStmt = db.prepare(`
  SELECT room_id AS roomId,
         COUNT(*) AS count,
         MAX(timestamp) AS lastTimestamp
  FROM chat_messages
  GROUP BY room_id
  ORDER BY lastTimestamp DESC
`);

// ─── In-memory state ───
const rooms = new Map();           // roomId → Set<socketId>
const users = new Map();           // socketId → { id, userName, roomId }
const transcribing = new Map();    // socketId → boolean
const userStatuses = new Map();    // socketId → { listening, recording, transcribing }
const screenSharing = new Map();   // socketId → boolean
const presentations = new Map();   // roomId → { presenterSocketId, files: [{ name, url }], currentIndex, zoom }

// ─── Helper functions ───
function formatTimestampForFilename(date) {
  const y = String(date.getFullYear()).slice(2);
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const h = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  const s = String(date.getSeconds()).padStart(2, '0');
  return `${y}${mo}${d}${h}${mi}${s}`;
}

function sanitizeNameForFilename(name) {
  return name.replace(/[^a-zA-Z0-9가-힣_-]/g, '_').slice(0, 30);
}

// ─── Express + Socket.io ───
const app = express();
app.use(cors());
app.use(express.json({ limit: '50mb' }));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  // Voice-message base64 payloads + presentation uploads only; signaling is tiny.
  // 15MB is plenty and keeps per-socket buffer memory reasonable under load.
  maxHttpBufferSize: 15e6,
  // Prefer websocket; polling fallback stays available for hostile networks.
  transports: ['websocket', 'polling'],
  // Signaling packets are small/incompressible — deflate CPU cost outweighs savings.
  perMessageDeflate: false,
  httpCompression: false,
  pingInterval: 25000,
  pingTimeout: 60000,
});

// ─── HTTP API endpoints ───

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', rooms: rooms.size });
});

// Get chat history for a room
app.get('/api/chat/:roomId', (req, res) => {
  const msgs = selectChatByRoomStmt.all(req.params.roomId);
  res.json({ roomId: req.params.roomId, messages: msgs });
});

// Delete chat history for a room
app.delete('/api/chat/:roomId', (req, res) => {
  deleteChatByRoomStmt.run(req.params.roomId);
  res.json({ roomId: req.params.roomId, cleared: true });
});

// List all rooms (admin)
app.get('/api/chat', (req, res) => {
  const roomsList = listRoomsStmt.all();
  res.json({ rooms: roomsList });
});

// Save meeting minutes
app.post('/api/minutes', (req, res) => {
  const { roomId, userName, content, format } = req.body;
  if (!content) return res.status(400).json({ error: 'content required' });

  const ext = format === 'txt' ? 'txt' : 'md';
  const ts = formatTimestampForFilename(new Date());
  const safeName = sanitizeNameForFilename(userName || 'unknown');
  const safeRoom = sanitizeNameForFilename(roomId || 'room');
  const filename = `${ts}_${safeRoom}_${safeName}.${ext}`;
  const filePath = path.join(minutesDir, filename);

  fs.writeFileSync(filePath, content, 'utf-8');
  console.log(`[Minutes] Saved: ${filename}`);

  res.json({ ok: true, filename, url: `/minutes/${filename}` });
});

// Serve audio files (MP3 streaming)
app.get('/media/:filename', (req, res) => {
  const filePath = path.join(audioDir, path.basename(req.params.filename));
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'not found' });

  const stat = fs.statSync(filePath);
  res.set({
    'Content-Type': 'audio/mpeg',
    'Content-Length': stat.size,
    'Accept-Ranges': 'bytes'
  });
  fs.createReadStream(filePath).pipe(res);
});

// Serve minutes files
app.get('/minutes/:filename', (req, res) => {
  const filePath = path.join(minutesDir, path.basename(req.params.filename));
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'not found' });
  res.download(filePath);
});

// ─── Presentation file upload ───
const presUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, presDir),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname);
      cb(null, `${uuidv4()}${ext}`);
    }
  }),
  limits: { fileSize: 50 * 1024 * 1024 }
});

app.post('/api/presentation/upload', presUpload.array('files', 50), (req, res) => {
  if (!req.files || req.files.length === 0) return res.status(400).json({ error: 'no files' });
  const result = req.files.map((f) => ({
    name: Buffer.from(f.originalname, 'latin1').toString('utf8'),
    url: `/api/presentation/file/${f.filename}`
  }));
  res.json({ files: result });
});

app.get('/api/presentation/file/:filename', (req, res) => {
  const filePath = path.join(presDir, path.basename(req.params.filename));
  if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'not found' });
  const ext = path.extname(filePath).toLowerCase();
  const mimeMap = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
    '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp',
    '.pdf': 'application/pdf',
    '.html': 'text/html', '.htm': 'text/html',
    '.txt': 'text/plain', '.md': 'text/plain', '.csv': 'text/plain',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  };
  res.set('Content-Type', mimeMap[ext] || 'application/octet-stream');
  fs.createReadStream(filePath).pipe(res);
});

// ─── Socket.io events ───
io.on('connection', (socket) => {
  console.log(`[Socket] Connected: ${socket.id}`);

  // Join room
  socket.on('join-room', ({ roomId, userId, userName }) => {
    socket.join(roomId);
    users.set(socket.id, { id: userId, userName, roomId });

    if (!rooms.has(roomId)) rooms.set(roomId, new Set());
    const room = rooms.get(roomId);

    // Send existing users to the new participant
    const existingUsers = [];
    for (const sid of room) {
      const u = users.get(sid);
      if (u) existingUsers.push({ userId: u.id, userName: u.userName, socketId: sid });
    }
    socket.emit('room-users', existingUsers);

    // Send transcription state list
    const transcribingIds = [];
    for (const sid of room) {
      if (transcribing.get(sid)) transcribingIds.push(sid);
    }
    socket.emit('transcription-state-list', { socketIds: transcribingIds });

    // Send user status list
    const statusList = [];
    for (const sid of room) {
      const st = userStatuses.get(sid);
      if (st) statusList.push({ socketId: sid, ...st });
    }
    socket.emit('user-status-list', { statuses: statusList });

    // Send screen sharing state list
    const screenSharingIds = [];
    for (const sid of room) {
      if (screenSharing.get(sid)) screenSharingIds.push(sid);
    }
    socket.emit('screen-share-state-list', { socketIds: screenSharingIds });

    // Send active presentation state
    const pres = presentations.get(roomId);
    if (pres) {
      const presenter = users.get(pres.presenterSocketId);
      socket.emit('presentation-state', {
        presenterSocketId: pres.presenterSocketId,
        presenterName: presenter?.userName || '',
        files: pres.files,
        currentIndex: pres.currentIndex,
        zoom: pres.zoom,
        scrollTop: pres.scrollTop || 0,
        scrollLeft: pres.scrollLeft || 0,
        viewportWidth: pres.viewportWidth || 0,
        viewportHeight: pres.viewportHeight || 0
      });
    }

    room.add(socket.id);

    // Notify others
    socket.to(roomId).emit('user-joined', {
      userId, userName, socketId: socket.id
    });

    console.log(`[Room] ${userName} joined ${roomId} (${room.size} users)`);
  });

  // WebRTC signaling
  socket.on('offer', ({ to, offer }) => {
    io.to(to).emit('offer', { from: socket.id, offer });
  });

  socket.on('answer', ({ to, answer }) => {
    io.to(to).emit('answer', { from: socket.id, answer });
  });

  socket.on('ice-candidate', ({ to, candidate }) => {
    io.to(to).emit('ice-candidate', { from: socket.id, candidate });
  });

  // Chat message
  socket.on('chat-message', ({ roomId, message, userName, type, duration, transcript }) => {
    const user = users.get(socket.id);
    let audioUrl = '';

    // Voice message: convert WebM → MP3
    if (type === 'voice' && message) {
      try {
        const buffer = Buffer.from(message, 'base64');
        const webmPath = path.join(tmpDir, `${uuidv4()}.webm`);
        fs.writeFileSync(webmPath, buffer);

        const ts = formatTimestampForFilename(new Date());
        const safeName = sanitizeNameForFilename(userName);
        let mp3Name = `${ts}_${safeName}.mp3`;

        let counter = 1;
        while (fs.existsSync(path.join(audioDir, mp3Name))) {
          mp3Name = `${ts}_${safeName}_${counter}.mp3`;
          counter += 1;
        }
        const mp3Path = path.join(audioDir, mp3Name);

        const result = spawnSync('ffmpeg', [
          '-y', '-i', webmPath,
          '-vn', '-acodec', 'libmp3lame', '-q:a', '4',
          mp3Path
        ], { stdio: 'ignore' });

        try { fs.unlinkSync(webmPath); } catch (_) {}

        if (result.status === 0 && fs.existsSync(mp3Path)) {
          const stats = fs.statSync(mp3Path);
          console.log(`[MP3] Saved: ${mp3Name} | Size: ${(stats.size / 1024).toFixed(2)} KB`);
          audioUrl = `/media/${mp3Name}`;
        } else if (result.error?.code === 'ENOENT') {
          console.warn('[MP3] ffmpeg not found; voice messages will not be saved as mp3.');
        }
      } catch (err) {
        console.error('[MP3] Conversion error:', err.message);
      }
    }

    const chatMessage = {
      id: uuidv4(),
      room_id: roomId,
      user_id: user?.id || '',
      user_name: userName,
      message: type === 'voice' ? '' : message,
      type: type || 'text',
      duration: duration || 0,
      timestamp: new Date().toISOString(),
      transcript: transcript || '',
      audio_path: audioUrl
    };

    try {
      insertChatStmt.run(chatMessage);
    } catch (err) {
      console.error('[DB] Insert error:', err.message);
    }

    io.to(roomId).emit('chat-message', {
      id: chatMessage.id,
      userId: chatMessage.user_id,
      userName: chatMessage.user_name,
      message: type === 'voice' ? '' : message,
      type: chatMessage.type,
      duration: chatMessage.duration,
      timestamp: chatMessage.timestamp,
      transcript: chatMessage.transcript,
      audioUrl
    });
  });

  // Voice message (separate event for base64 audio upload)
  socket.on('voice-message', ({ roomId, message, userName, duration, transcript }) => {
    socket.emit('chat-message', { roomId, message, userName, type: 'voice', duration, transcript });
  });

  // Screen sharing
  socket.on('screen-share-start', ({ roomId }) => {
    const user = users.get(socket.id);
    screenSharing.set(socket.id, true);
    socket.to(roomId).emit('user-screen-share', {
      userId: user?.id, socketId: socket.id, sharing: true
    });
  });

  socket.on('screen-share-stop', ({ roomId }) => {
    const user = users.get(socket.id);
    screenSharing.delete(socket.id);
    socket.to(roomId).emit('user-screen-share', {
      userId: user?.id, socketId: socket.id, sharing: false
    });
  });

  // File presentation
  socket.on('presentation-start', ({ roomId, files, viewportWidth, viewportHeight }) => {
    const user = users.get(socket.id);
    const pres = { presenterSocketId: socket.id, files, currentIndex: 0, zoom: 1, scrollTop: 0, scrollLeft: 0, viewportWidth: viewportWidth || 0, viewportHeight: viewportHeight || 0 };
    presentations.set(roomId, pres);
    socket.to(roomId).emit('presentation-state', {
      presenterSocketId: socket.id,
      presenterName: user?.userName || '',
      files, currentIndex: 0, zoom: 1, scrollTop: 0, scrollLeft: 0,
      viewportWidth: pres.viewportWidth, viewportHeight: pres.viewportHeight
    });
    console.log(`[Presentation] ${user?.userName} started presenting ${files.length} file(s) in ${roomId}`);
  });

  socket.on('presentation-update', ({ roomId, currentIndex, zoom, scrollTop, scrollLeft, viewportWidth, viewportHeight }) => {
    const pres = presentations.get(roomId);
    if (!pres) return;
    if (pres.presenterSocketId !== socket.id) return;
    if (currentIndex !== undefined) { pres.currentIndex = currentIndex; pres.scrollTop = 0; pres.scrollLeft = 0; }
    if (zoom !== undefined) pres.zoom = zoom;
    if (scrollTop !== undefined) pres.scrollTop = scrollTop;
    if (scrollLeft !== undefined) pres.scrollLeft = scrollLeft;
    if (viewportWidth !== undefined) pres.viewportWidth = viewportWidth;
    if (viewportHeight !== undefined) pres.viewportHeight = viewportHeight;
    socket.to(roomId).emit('presentation-update', {
      currentIndex: pres.currentIndex, zoom: pres.zoom,
      scrollTop: pres.scrollTop, scrollLeft: pres.scrollLeft,
      viewportWidth: pres.viewportWidth, viewportHeight: pres.viewportHeight
    });
  });

  socket.on('presentation-stop', ({ roomId }) => {
    presentations.delete(roomId);
    socket.to(roomId).emit('presentation-stop');
    const user = users.get(socket.id);
    console.log(`[Presentation] ${user?.userName} stopped presenting in ${roomId}`);
  });

  // Presenter cursor & drag relay
  socket.on('presentation-cursor', (data) => {
    const { roomId, x, y, visible, dragging, dragStart } = data || {};
    if (!roomId) return;
    const pres = presentations.get(roomId);
    if (!pres || pres.presenterSocketId !== socket.id) return;
    socket.to(roomId).emit('presentation-cursor', { x, y, visible, dragging, dragStart });
  });

  // Live transcript
  socket.on('live-transcript', (data) => {
    const user = users.get(socket.id);
    if (user) {
      socket.to(user.roomId).emit('live-transcript', {
        ...data,
        socketId: socket.id,
        userName: user.userName
      });
    }
  });

  // Transcription state
  socket.on('transcription-state', ({ roomId, active }) => {
    transcribing.set(socket.id, active);
    socket.to(roomId).emit('transcription-state', {
      socketId: socket.id, active
    });
  });

  // Pin participant (broadcast tile overlay to all in room)
  socket.on('pin-participant', ({ roomId, pinnedId, position }) => {
    const user = users.get(socket.id);
    const rid = user?.roomId || roomId;
    console.log('[pin-participant] from:', socket.id, 'room:', rid, 'pinnedId:', pinnedId);
    io.in(rid).emit('pin-participant', { pinnedId, position, fromSocketId: socket.id });
  });

  socket.on('unpin-participant', ({ roomId }) => {
    const user = users.get(socket.id);
    const rid = user?.roomId || roomId;
    io.in(rid).emit('unpin-participant');
  });

  // User status
  socket.on('user-status', ({ roomId, listening, recording, transcribing: trans }) => {
    userStatuses.set(socket.id, { listening, recording, transcribing: trans });
    socket.to(roomId).emit('user-status', {
      socketId: socket.id, listening, recording, transcribing: trans
    });
  });

  // Disconnect
  socket.on('disconnect', () => {
    const user = users.get(socket.id);
    if (user) {
      const room = rooms.get(user.roomId);
      if (room) {
        room.delete(socket.id);
        if (room.size === 0) rooms.delete(user.roomId);
      }

      socket.to(user.roomId).emit('user-left', {
        userId: user.id, userName: user.userName, socketId: socket.id
      });

      // Clean up presentation if presenter disconnects
      const pres = presentations.get(user.roomId);
      if (pres && pres.presenterSocketId === socket.id) {
        presentations.delete(user.roomId);
        socket.to(user.roomId).emit('presentation-stop');
      }

      console.log(`[Room] ${user.userName} left ${user.roomId}`);
    }

    users.delete(socket.id);
    transcribing.delete(socket.id);
    userStatuses.delete(socket.id);
    screenSharing.delete(socket.id);
    console.log(`[Socket] Disconnected: ${socket.id}`);
  });
});

// ─── Start server ───
const PORT = process.env.PORT || 3001;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`[Server] Running on http://0.0.0.0:${PORT}`);
  console.log(`[Server] Data directory: ${dataDir}`);
});
