import { useState, useEffect, useRef, useCallback, memo } from 'react';
import { io } from 'socket.io-client';
import { v4 as uuidv4 } from 'uuid';

// ─── Constants ───
const VIRTUAL_BG_PRESETS = [
  { id: 'blur', label: '흐리게', type: 'blur' },
  { id: 'library', label: '서재', type: 'image', url: 'https://images.unsplash.com/photo-1507842217343-583bb7270b66?w=1280&q=80' },
  { id: 'living', label: '거실', type: 'image', url: 'https://images.unsplash.com/photo-1586023492125-27b2c045efd7?w=1280&q=80' },
  { id: 'office', label: '사무실', type: 'image', url: 'https://images.unsplash.com/photo-1497366216548-37526070297c?w=1280&q=80' },
];
const VIRTUAL_BG_BLUR_PX = 15;
const MAX_CUSTOM_BG_SIZE = 5 * 1024 * 1024;

const isMobileDevice = () =>
  /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) ||
  window.innerWidth <= 768;

const getVideoConstraints = (facingMode = 'user', strictFacingMode = false) =>
  isMobileDevice()
    ? {
      width: { ideal: 480, max: 1280 },
      height: { ideal: 360, max: 720 },
      frameRate: { ideal: 20, max: 30 },
      aspectRatio: { ideal: 16 / 9 },
      ...(facingMode
        ? { facingMode: strictFacingMode ? { exact: facingMode } : facingMode }
        : {}),
    }
    : {
      width: { ideal: 960, max: 1280 },
      height: { ideal: 540, max: 720 },
      frameRate: { ideal: 24, max: 30 },
      aspectRatio: { ideal: 16 / 9 },
    };

// Adaptive bitrate table (kbps) based on mesh participant count.
// Mesh bandwidth scales O(N^2): sender sends N-1 copies. Lower per-peer budget as peers grow.
// Only integer scaleResolutionDownBy values are used — some browsers silently
// drop frames when a fractional value is combined with a fresh sender.
const getVideoBudget = (peerCount) => {
  if (peerCount <= 1) return { maxBitrateKbps: 1200, maxFramerate: 30, scaleResolutionDownBy: 1 };
  if (peerCount <= 2) return { maxBitrateKbps: 900, maxFramerate: 30, scaleResolutionDownBy: 1 };
  if (peerCount <= 3) return { maxBitrateKbps: 600, maxFramerate: 24, scaleResolutionDownBy: 1 };
  if (peerCount <= 5) return { maxBitrateKbps: 350, maxFramerate: 20, scaleResolutionDownBy: 2 };
  return { maxBitrateKbps: 220, maxFramerate: 15, scaleResolutionDownBy: 2 };
};

const applyVideoSenderParams = async (sender, budget) => {
  if (!sender || sender.track?.kind !== 'video') return;
  try {
    const params = sender.getParameters();
    // Don't touch encodings the browser hasn't materialized yet; that tends
    // to produce a sender that connects but delivers a black stream.
    if (!params.encodings || params.encodings.length === 0) return;
    params.encodings[0].maxBitrate = budget.maxBitrateKbps * 1000;
    params.encodings[0].maxFramerate = budget.maxFramerate;
    if (budget.scaleResolutionDownBy > 1) {
      params.encodings[0].scaleResolutionDownBy = budget.scaleResolutionDownBy;
    } else {
      delete params.encodings[0].scaleResolutionDownBy;
    }
    params.degradationPreference = 'maintain-framerate';
    await sender.setParameters(params);
  } catch (err) {
    // Some browsers reject setParameters before negotiation completes; safe to ignore.
  }
};

const buildAudioConstraints = (forRecording = false) => ({
  echoCancellation: !forRecording,
  noiseSuppression: !forRecording,
  autoGainControl: !forRecording,
});

const arrayBufferToBase64 = (buffer) => {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
};

const normalizeTranscriptText = (text) => (text || '').replace(/\s+/g, ' ').trim();

const getOverlapSuffixPrefixLength = (leftText, rightText) => {
  const left = normalizeTranscriptText(leftText);
  const right = normalizeTranscriptText(rightText);
  if (!left || !right) return 0;
  const maxLen = Math.min(left.length, right.length);
  for (let len = maxLen; len >= 1; len--) {
    if (left.slice(-len) === right.slice(0, len)) return len;
  }
  return 0;
};

const getIncrementalTranscript = (previousFullText, currentFullText) => {
  const prev = normalizeTranscriptText(previousFullText);
  const curr = normalizeTranscriptText(currentFullText);
  if (!curr) return '';
  if (!prev) return curr;
  if (curr === prev) return '';
  if (curr.startsWith(prev)) return curr.slice(prev.length).trim();
  if (prev.startsWith(curr) || prev.endsWith(curr) || prev.includes(curr)) return '';
  const overlapLen = getOverlapSuffixPrefixLength(prev, curr);
  if (overlapLen >= 5) return curr.slice(overlapLen).trim();
  return curr;
};

const mergeTranscriptEntry = (prev, entry) => {
  const text = normalizeTranscriptText(entry?.text);
  if (!text) return prev;

  const normalizedEntry = { ...entry, text };
  const last = prev[prev.length - 1];
  if (!last) return [...prev, normalizedEntry];

  const sameSpeaker =
    (last.socketId || '') === (normalizedEntry.socketId || '') &&
    (last.userName || '') === (normalizedEntry.userName || '');
  const sameSession =
    (last.sessionId || '') === (normalizedEntry.sessionId || '');

  if (!sameSpeaker || !sameSession) return [...prev, normalizedEntry];

  const lastText = normalizeTranscriptText(last.text);
  if (!lastText) return [...prev.slice(0, -1), { ...last, ...normalizedEntry }];
  if (text === lastText || lastText.endsWith(text) || lastText.includes(text)) return prev;

  let combinedText = '';
  if (text.startsWith(lastText)) {
    combinedText = text;
  } else if (lastText.startsWith(text)) {
    combinedText = lastText;
  } else {
    const overlapLen = getOverlapSuffixPrefixLength(lastText, text);
    if (overlapLen >= 5) {
      combinedText = normalizeTranscriptText(`${lastText}${text.slice(overlapLen)}`);
    } else {
      combinedText = normalizeTranscriptText(`${lastText} ${text}`);
    }
  }

  const updated = [...prev];
  updated[updated.length - 1] = {
    ...last,
    text: combinedText,
    timestamp: normalizedEntry.timestamp || last.timestamp,
    receivedAt: normalizedEntry.receivedAt || last.receivedAt,
  };
  return updated;
};

const downloadBlob = (blob, filename) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
};

const getSupportedAudioRecorderOptions = () => {
  if (typeof MediaRecorder === 'undefined') return null;
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
  ];
  for (const mimeType of candidates) {
    if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(mimeType)) {
      return { mimeType };
    }
  }
  return null;
};

const getAudioStreamForRecording = async () => {
  const attempts = [
    { audio: buildAudioConstraints(true) },
    { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } },
    { audio: true },
  ];
  let lastError = null;
  for (const constraints of attempts) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('audio_getusermedia_failed');
};

const ICE_SERVERS = {
  iceServers: [
    { urls: import.meta.env.VITE_COTURN_STUN_URL || 'stun:localhost:3478' },
    {
      urls: import.meta.env.VITE_COTURN_TURN_URL || 'turn:localhost:3478',
      username: import.meta.env.VITE_COTURN_USERNAME || 'webrtc',
      credential: import.meta.env.VITE_COTURN_CREDENTIAL || 'webrtcpass',
    },
  ],
};

// ─── App Component ───
export default function App() {
  // Meeting state
  const [isInRoom, setIsInRoom] = useState(false);
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [roomId, setRoomId] = useState('');
  const [userName, setUserName] = useState('');
  const [userId] = useState(() => uuidv4());
  const [participants, setParticipants] = useState([]);

  // Media control
  const [isAudioMuted, setIsAudioMuted] = useState(false);
  const [isVideoMuted, setIsVideoMuted] = useState(false);
  const [isScreenSharing, setIsScreenSharing] = useState(false);
  const [localStream, setLocalStream] = useState(null);
  const [facingMode, setFacingMode] = useState('user');

  // Virtual background
  const [isVirtualBackgroundEnabled, setIsVirtualBackgroundEnabled] = useState(false);
  const [virtualBackgroundPreset, setVirtualBackgroundPreset] = useState(VIRTUAL_BG_PRESETS[0]);
  const [customBackgrounds, setCustomBackgrounds] = useState([]);
  const [showVBMenu, setShowVBMenu] = useState(false);

  // Chat
  const [isChatOpen, setIsChatOpen] = useState(false);
  const [messages, setMessages] = useState([]);
  const [newMessage, setNewMessage] = useState('');
  const [chatSearch, setChatSearch] = useState('');

  // Voice recording / transcription
  const [isRecording, setIsRecording] = useState(false);
  const [isRecordingStarting, setIsRecordingStarting] = useState(false);
  const [hasMicrophone, setHasMicrophone] = useState(true);
  const [recordingTime, setRecordingTime] = useState(0);
  const [recordingLiveText, setRecordingLiveText] = useState('');

  // Live transcription
  const [isLiveTranscribing, setIsLiveTranscribing] = useState(false);
  const [liveTranscript, setLiveTranscript] = useState([]);       // permanent log
  const [interimTranscript, setInterimTranscript] = useState(''); // typing indicator

  // File presentation
  const [presentationFiles, setPresentationFiles] = useState([]); // [{ name, dataUrl }]
  const [presentationIndex, setPresentationIndex] = useState(0);
  const [presentationZoom, setPresentationZoom] = useState(1);
  const [isPresenting, setIsPresenting] = useState(false);        // local user is presenter
  const [remotePresentation, setRemotePresentation] = useState(null); // { presenterName, files, currentIndex, zoom, scrollTop, scrollLeft }
  const presentationContainerRef = useRef(null);
  const presentationIframeRef = useRef(null);
  const presentationScrollThrottleRef = useRef(null);

  // Presenter cursor for non-presenters
  const [remoteCursor, setRemoteCursor] = useState(null); // { x, y, visible, dragging, dragTrail }
  const [cursorDebug, setCursorDebug] = useState(''); // debug
  const presenterDragRef = useRef({ dragging: false, start: null });
  const cursorThrottleRef = useRef(null);
  const cursorHideTimerRef = useRef(null);
  const presentationContentRef = useRef(null);
  const [mirrorContainerSize, setMirrorContainerSize] = useState({ w: 0, h: 0 });
  const mirrorOuterRef = useRef(null);

  // UI
  const [isParticipantsOpen, setIsParticipantsOpen] = useState(false);
  const [pinnedParticipant, setPinnedParticipant] = useState(null); // socketId of pinned participant (or 'local')
  const [pinnedPosition, setPinnedPosition] = useState({ xPct: 0, yPct: 0 }); // position in main area (%)
  const mainVideoAreaRef = useRef(null);
  const pinnedDragOffset = useRef({ x: 0, y: 0 });
  const [isTranscriptOpen, setIsTranscriptOpen] = useState(false);
  const [isControlsCollapsed, setIsControlsCollapsed] = useState(false);
  const [userStatuses, setUserStatuses] = useState(new Map());
  const [showAdminPage, setShowAdminPage] = useState(false);
  const [adminRooms, setAdminRooms] = useState([]);
  const [adminMessages, setAdminMessages] = useState([]);
  const [adminSelectedRoom, setAdminSelectedRoom] = useState('');
  const [playingAudioId, setPlayingAudioId] = useState(null);

  // Refs
  const socketRef = useRef(null);
  const peerConnectionsRef = useRef(new Map());
  const localVideoRef = useRef(null);
  const localVideoTileRef = useRef(null);
  const localStreamRef = useRef(null);
  const canvasRef = useRef(null);
  const segmentationRef = useRef(null);
  const mediaRecorderRef = useRef(null);
  const audioChunksRef = useRef([]);
  const recognitionRef = useRef(null);
  const voiceTranscriptRef = useRef('');
  const recordingFinalTranscriptRef = useRef('');
  const recordingTimerRef = useRef(null);
  const recordingTimeRef = useRef(0);
  const chatEndRef = useRef(null);
  const transcriptEndRef = useRef(null);
  const bgImageRef = useRef(null);
  const animFrameRef = useRef(null);
  const screenStreamRef = useRef(null);
  const screenSendersRef = useRef(new Map());
  const virtualBgVideoTrackRef = useRef(null);
  const virtualBgStreamRef = useRef(null);
  const virtualBgInputVideoRef = useRef(null);
  const resumeVirtualBgOnFrontRef = useRef(false);
  const startVirtualBackgroundRef = useRef(null);
  const touchStartYRef = useRef(0);
  const touchDeltaYRef = useRef(0);
  const audioElRef = useRef(null);
  const liveRecognitionRef = useRef(null); // separate ref for live transcription
  const liveFinalTranscriptRef = useRef('');
  const liveSessionIdRef = useRef('');
  const chatInputComposingRef = useRef(false);
  const fileInputRef = useRef(null);

  // ─── Helpers ───
  const getFilteredMessages = useCallback(() => {
    if (!chatSearch.trim()) return messages;
    const q = chatSearch.toLowerCase();
    return messages.filter(
      (m) =>
        (m.message && m.message.toLowerCase().includes(q)) ||
        (m.userName && m.userName.toLowerCase().includes(q)) ||
        (m.transcript && m.transcript.toLowerCase().includes(q))
    );
  }, [messages, chatSearch]);

  const refreshMicrophoneState = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) {
      setHasMicrophone(true);
      return;
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const found = devices.some((d) => d.kind === 'audioinput');
      setHasMicrophone(found);
    } catch (_) {
      // If detection fails, keep feature available and defer to runtime error handling.
      setHasMicrophone(true);
    }
  }, []);

  // ─── Camera stream helper ───
  const applyCameraStream = useCallback(
    async ({ video = true, audio = true, cameraFacingMode, strictFacingMode = false, releaseCurrentVideoFirst = false }) => {
      try {
        const fm = cameraFacingMode || facingMode;
        if (releaseCurrentVideoFirst && localStreamRef.current) {
          localStreamRef.current.getVideoTracks().forEach((t) => t.stop());
        }
        const stream = await navigator.mediaDevices.getUserMedia({
          video: video ? getVideoConstraints(fm, strictFacingMode) : false,
          audio: audio ? buildAudioConstraints() : false,
        });
        if (localStreamRef.current) {
          localStreamRef.current.getTracks().forEach((t) => t.stop());
        }
        localStreamRef.current = stream;
        setLocalStream(stream);
        if (localVideoRef.current) {
          if (isVirtualBackgroundEnabled && virtualBgStreamRef.current) localVideoRef.current.srcObject = virtualBgStreamRef.current;
          else localVideoRef.current.srcObject = stream;
        }
        peerConnectionsRef.current.forEach((pc) => {
          const senders = pc.getSenders();
          stream.getTracks().forEach((track) => {
            const sender = senders.find((s) => s.track && s.track.kind === track.kind);
            if (sender) sender.replaceTrack(track);
          });
        });
        if (virtualBgVideoTrackRef.current) {
          peerConnectionsRef.current.forEach((pc) => {
            const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
            if (sender) sender.replaceTrack(virtualBgVideoTrackRef.current);
          });
        }
        if (isVirtualBackgroundEnabled && virtualBgInputVideoRef.current) {
          virtualBgInputVideoRef.current.srcObject = stream;
          try { await virtualBgInputVideoRef.current.play(); } catch (_) {}
        }
        return stream;
      } catch (err) {
        console.error('Failed to get media:', err);
        return null;
      }
    },
    [facingMode, isVirtualBackgroundEnabled]
  );

  // ─── WebRTC: create peer connection ───
  const createPeerConnection = useCallback((socketId) => {
    const pc = new RTCPeerConnection(ICE_SERVERS);
    if (localStreamRef.current) {
      localStreamRef.current.getTracks().forEach((track) => {
        pc.addTrack(track, localStreamRef.current);
      });
      if (virtualBgVideoTrackRef.current) {
        const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
        if (sender) sender.replaceTrack(virtualBgVideoTrackRef.current);
      }
    }
    pc.onicecandidate = (event) => {
      if (event.candidate && socketRef.current) {
        socketRef.current.emit('ice-candidate', { to: socketId, candidate: event.candidate });
      }
    };
    pc.ontrack = (event) => {
      const incomingStream = event.streams[0];
      setParticipants((prev) =>
        prev.map((p) => {
          if (p.socketId !== socketId) return p;
          // If camera stream already exists and this is a different stream → screen share
          if (p.stream && p.stream.id !== incomingStream.id) {
            return { ...p, screenStream: incomingStream };
          }
          return { ...p, stream: incomingStream };
        })
      );
    };
    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      console.log(`[WebRTC] ${socketId} → ${state}`);
      if (state === 'connected') {
        // Apply adaptive encoding budget only after negotiation has assigned
        // encodings. Doing this earlier can leave Chrome's sender stuck and
        // delivering a black frame to the remote side.
        const peers = Math.max(1, peerConnectionsRef.current.size);
        const budget = getVideoBudget(peers);
        const videoSender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
        if (videoSender) applyVideoSenderParams(videoSender, budget);
      }
      if (state === 'failed' || state === 'closed') {
        pc.close();
        peerConnectionsRef.current.delete(socketId);
        setParticipants((prev) => prev.filter((p) => p.socketId !== socketId));
      }
    };
    pc.oniceconnectionstatechange = () => {
      console.log(`[ICE] ${socketId} → ${pc.iceConnectionState}`);
    };
    peerConnectionsRef.current.set(socketId, pc);
    return pc;
  }, []);

  // ─── Join room ───
  const joinRoom = useCallback(async () => {
    if (!roomId.trim() || !userName.trim()) return;
    let stream = localStreamRef.current;
    if (!stream || stream.getVideoTracks().length === 0) {
      stream = await applyCameraStream({ video: true, audio: true });
      if (!stream) {
        // Allow joining with camera-only when microphone is unavailable.
        stream = await applyCameraStream({ video: true, audio: false });
      }
    } else if (stream.getAudioTracks().length === 0) {
      try {
        let audioOnly;
        try {
          audioOnly = await navigator.mediaDevices.getUserMedia({ audio: buildAudioConstraints(), video: false });
        } catch (_) {
          audioOnly = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        }
        const audioTrack = audioOnly.getAudioTracks()[0];
        if (audioTrack) {
          stream.addTrack(audioTrack);
          localStreamRef.current = stream;
          setLocalStream(new MediaStream(stream.getTracks()));
        }
      } catch (err) {
        console.warn('Failed to attach audio for join. Joining without microphone:', err);
        if (err?.name === 'NotFoundError') setHasMicrophone(false);
      }
    }
    if (!stream) return;

    const socket = io({ transports: ['websocket', 'polling'] });
    socketRef.current = socket;

    socket.on('connect', () => {
      console.log('[Socket] Connected:', socket.id);
      socket.emit('join-room', { roomId, userId, userName });
    });

    socket.on('room-users', async (existingUsers) => {
      setParticipants(existingUsers.map((u) => ({ ...u, stream: null })));
      for (const user of existingUsers) {
        const pc = createPeerConnection(user.socketId);
        try {
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          socket.emit('offer', { to: user.socketId, offer });
        } catch (err) {
          console.error('[WebRTC] Offer error:', err);
        }
      }
    });

    socket.on('user-joined', ({ userId: uid, userName: uname, socketId: sid }) => {
      setParticipants((prev) => {
        if (prev.some((p) => p.socketId === sid)) return prev;
        return [...prev, { userId: uid, userName: uname, socketId: sid, stream: null }];
      });
    });

    socket.on('user-left', ({ socketId: sid }) => {
      const pc = peerConnectionsRef.current.get(sid);
      if (pc) { pc.close(); peerConnectionsRef.current.delete(sid); }
      setParticipants((prev) => prev.filter((p) => p.socketId !== sid));
    });

    socket.on('offer', async ({ from, offer }) => {
      let pc = peerConnectionsRef.current.get(from);
      const isNewPc = !pc;
      if (!pc) pc = createPeerConnection(from);
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(offer));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        socket.emit('answer', { to: from, answer });
      } catch (err) {
        console.error('[WebRTC] Answer error:', err);
        return;
      }
      // After initial exchange, if screen sharing, add screen track and renegotiate
      if (isNewPc && screenStreamRef.current) {
        const screenTrack = screenStreamRef.current.getVideoTracks()[0];
        if (screenTrack) {
          const sender = pc.addTrack(screenTrack, screenStreamRef.current);
          screenSendersRef.current.set(from, sender);
          try {
            const newOffer = await pc.createOffer();
            await pc.setLocalDescription(newOffer);
            socket.emit('offer', { to: from, offer: newOffer });
          } catch (err) {
            console.error('[WebRTC] Screen share renegotiation error:', err);
          }
        }
      }
    });

    socket.on('answer', async ({ from, answer }) => {
      const pc = peerConnectionsRef.current.get(from);
      if (pc) {
        try { await pc.setRemoteDescription(new RTCSessionDescription(answer)); }
        catch (err) { console.error('[WebRTC] setRemoteDescription error:', err); }
      }
    });

    socket.on('ice-candidate', async ({ from, candidate }) => {
      const pc = peerConnectionsRef.current.get(from);
      if (pc) {
        try { await pc.addIceCandidate(new RTCIceCandidate(candidate)); }
        catch (err) { console.error('[WebRTC] ICE error:', err); }
      }
    });

    socket.on('chat-message', (msg) => {
      setMessages((prev) => [...prev, msg]);
    });

    socket.on('user-screen-share', ({ socketId: sid, sharing }) => {
      setParticipants((prev) =>
        prev.map((p) => {
          if (p.socketId !== sid) return p;
          if (sharing) return { ...p, isScreenSharing: true };
          return { ...p, isScreenSharing: false, screenStream: null };
        })
      );
    });

    // Live transcript from other users → append to permanent log
    socket.on('live-transcript', (data) => {
      setLiveTranscript((prev) =>
        mergeTranscriptEntry(prev, { ...data, receivedAt: Date.now() })
      );
    });

    socket.on('transcription-state', ({ socketId: sid, active }) => {
      setParticipants((prev) =>
        prev.map((p) => (p.socketId === sid ? { ...p, isTranscribing: active } : p))
      );
    });

    socket.on('transcription-state-list', ({ socketIds }) => {
      setParticipants((prev) =>
        prev.map((p) => ({ ...p, isTranscribing: socketIds.includes(p.socketId) }))
      );
    });

    socket.on('screen-share-state-list', ({ socketIds }) => {
      setParticipants((prev) =>
        prev.map((p) => ({ ...p, isScreenSharing: socketIds.includes(p.socketId) }))
      );
    });

    // Presentation events
    socket.on('presentation-state', ({ presenterName, files, currentIndex, zoom, scrollTop, scrollLeft, viewportWidth, viewportHeight }) => {
      setRemotePresentation({ presenterName, files, currentIndex, zoom, scrollTop: scrollTop || 0, scrollLeft: scrollLeft || 0, viewportWidth: viewportWidth || 0, viewportHeight: viewportHeight || 0 });
    });
    socket.on('presentation-update', ({ currentIndex, zoom, scrollTop, scrollLeft, viewportWidth, viewportHeight }) => {
      setRemotePresentation((prev) => {
        if (!prev) return prev;
        // If page changed, reset iframe ready flag
        if (currentIndex !== undefined && currentIndex !== prev.currentIndex) {
          iframeReadyRef.current = false;
        }
        return {
          ...prev, currentIndex, zoom,
          scrollTop: scrollTop ?? prev.scrollTop, scrollLeft: scrollLeft ?? prev.scrollLeft,
          viewportWidth: viewportWidth ?? prev.viewportWidth, viewportHeight: viewportHeight ?? prev.viewportHeight
        };
      });
    });
    socket.on('presentation-stop', () => {
      setRemotePresentation(null);
      setRemoteCursor(null);
      // Restore local camera to main video after remote presentation ends
      if (localVideoRef.current) {
        if (virtualBgStreamRef.current) localVideoRef.current.srcObject = virtualBgStreamRef.current;
        else if (localStreamRef.current) localVideoRef.current.srcObject = localStreamRef.current;
      }
    });

    socket.on('presentation-cursor', (data) => {
      if (!data || !data.visible) return;
      setRemoteCursor(data);
      // Auto-hide cursor after 3s of no updates
      if (cursorHideTimerRef.current) clearTimeout(cursorHideTimerRef.current);
      cursorHideTimerRef.current = setTimeout(() => setRemoteCursor(null), 5000);
    });

    socket.on('user-status', ({ socketId: sid, listening, recording, transcribing }) => {
      setUserStatuses((prev) => {
        const next = new Map(prev);
        next.set(sid, { listening, recording, transcribing });
        return next;
      });
    });

    socket.on('user-status-list', ({ statuses }) => {
      const map = new Map();
      statuses.forEach((s) => map.set(s.socketId, s));
      setUserStatuses(map);
    });

    socket.on('pin-participant', ({ pinnedId, position, fromSocketId }) => {
      // Skip if I'm the one who sent this (I already set state in onDrop)
      if (fromSocketId === socket.id) return;
      // If the pinnedId is my own socketId, treat as 'local'
      const resolvedId = pinnedId === socket.id ? 'local' : pinnedId;
      setPinnedParticipant(resolvedId);
      setPinnedPosition(position);
    });
    socket.on('unpin-participant', () => {
      setPinnedParticipant(null);
    });

    socket.on('disconnect', () => {
      console.log('[Socket] Disconnected');
    });

    setIsInRoom(true);
    setIsPreviewing(false);
  }, [roomId, userName, userId, applyCameraStream, createPeerConnection]);

  // ─── Leave room ───
  const leaveRoom = useCallback(() => {
    peerConnectionsRef.current.forEach((pc) => pc.close());
    peerConnectionsRef.current.clear();
    if (socketRef.current) { socketRef.current.disconnect(); socketRef.current = null; }
    if (localStreamRef.current) { localStreamRef.current.getTracks().forEach((t) => t.stop()); localStreamRef.current = null; }
    if (recognitionRef.current) { try { recognitionRef.current.stop(); } catch (_) {} recognitionRef.current = null; }
    if (liveRecognitionRef.current) { try { liveRecognitionRef.current.stop(); } catch (_) {} liveRecognitionRef.current = null; }
    if (animFrameRef.current) cancelAnimationFrame(animFrameRef.current);
    if (recordingTimerRef.current) { clearInterval(recordingTimerRef.current); recordingTimerRef.current = null; }
    recordingTimeRef.current = 0;
    if (screenStreamRef.current) { screenStreamRef.current.getTracks().forEach((t) => t.stop()); screenStreamRef.current = null; }
    screenSendersRef.current.clear();
    virtualBgInputVideoRef.current = null;
    resumeVirtualBgOnFrontRef.current = false;
    setLocalStream(null);
    setIsInRoom(false);
    setParticipants([]);
    setMessages([]);
    setIsScreenSharing(false);
    setIsChatOpen(false);
    setIsParticipantsOpen(false);
    setIsTranscriptOpen(false);
    setIsRecording(false);
    setIsRecordingStarting(false);
    setIsLiveTranscribing(false);
    setPresentationFiles([]);
    setPresentationIndex(0);
    setPresentationZoom(1);
    setIsPresenting(false);
    setRemotePresentation(null);
    setLiveTranscript([]);
    setInterimTranscript('');
    setRecordingLiveText('');
    setRecordingTime(0);
    recordingFinalTranscriptRef.current = '';
    liveFinalTranscriptRef.current = '';
    liveSessionIdRef.current = '';
    setIsVirtualBackgroundEnabled(false);
    setShowVBMenu(false);
    setUserStatuses(new Map());
  }, []);

  // ─── Preview ───
  const startPreview = useCallback(async () => {
    // Preview should not depend on microphone availability/permission.
    const stream = await applyCameraStream({ video: true, audio: false });
    if (stream) setIsPreviewing(true);
  }, [applyCameraStream]);

  const stopPreview = useCallback(() => {
    if (animFrameRef.current) { cancelAnimationFrame(animFrameRef.current); animFrameRef.current = null; }
    if (segmentationRef.current) { segmentationRef.current.close(); segmentationRef.current = null; }
    virtualBgVideoTrackRef.current = null;
    virtualBgInputVideoRef.current = null;
    resumeVirtualBgOnFrontRef.current = false;
    if (virtualBgStreamRef.current) {
      virtualBgStreamRef.current.getTracks().forEach((t) => t.stop());
      virtualBgStreamRef.current = null;
    }
    if (localStreamRef.current) { localStreamRef.current.getTracks().forEach((t) => t.stop()); localStreamRef.current = null; }
    setLocalStream(null);
    setIsVirtualBackgroundEnabled(false);
    setShowVBMenu(false);
    setIsPreviewing(false);
  }, []);

  // ─── Audio / Video toggle ───
  const toggleAudio = useCallback(() => {
    if (localStreamRef.current) localStreamRef.current.getAudioTracks().forEach((t) => { t.enabled = isAudioMuted; });
    setIsAudioMuted((v) => !v);
  }, [isAudioMuted]);

  const toggleVideo = useCallback(() => {
    if (localStreamRef.current) localStreamRef.current.getVideoTracks().forEach((t) => { t.enabled = isVideoMuted; });
    setIsVideoMuted((v) => !v);
  }, [isVideoMuted]);

  const switchCamera = useCallback(async () => {
    if (!isMobileDevice() || isVideoMuted) return;
    const newFacing = facingMode === 'user' ? 'environment' : 'user';
    setFacingMode(newFacing);

    // Rear camera should always show the real scene (no virtual background overlay).
    if (newFacing === 'environment') {
      resumeVirtualBgOnFrontRef.current = isVirtualBackgroundEnabled;
      if (isVirtualBackgroundEnabled) {
        if (animFrameRef.current) { cancelAnimationFrame(animFrameRef.current); animFrameRef.current = null; }
        if (segmentationRef.current) { segmentationRef.current.close(); segmentationRef.current = null; }
        virtualBgVideoTrackRef.current = null;
        if (virtualBgInputVideoRef.current) {
          virtualBgInputVideoRef.current.srcObject = null;
          virtualBgInputVideoRef.current = null;
        }
        if (virtualBgStreamRef.current) {
          virtualBgStreamRef.current.getTracks().forEach((t) => t.stop());
          virtualBgStreamRef.current = null;
        }
        setIsVirtualBackgroundEnabled(false);
      }
    }

    let switched = await applyCameraStream({
      video: true,
      audio: !isAudioMuted,
      cameraFacingMode: newFacing,
      strictFacingMode: true,
      releaseCurrentVideoFirst: true,
    });
    if (!switched) {
      switched = await applyCameraStream({
        video: true,
        audio: !isAudioMuted,
        cameraFacingMode: newFacing,
        releaseCurrentVideoFirst: true,
      });
    }
    if (newFacing === 'user' && switched && resumeVirtualBgOnFrontRef.current && !isVirtualBackgroundEnabled) {
      if (startVirtualBackgroundRef.current) await startVirtualBackgroundRef.current(virtualBackgroundPreset);
      resumeVirtualBgOnFrontRef.current = false;
    }
  }, [facingMode, isVideoMuted, isAudioMuted, isVirtualBackgroundEnabled, virtualBackgroundPreset, applyCameraStream]);

  // ─── File Presentation ───
  const startPresentation = useCallback((files) => {
    // files: [{ name, url }]
    if (!files.length) return;
    setPresentationFiles(files);
    setPresentationIndex(0);
    setPresentationZoom(1);
    setIsPresenting(true);
    if (socketRef.current) {
      // Send presenter's viewport dimensions so non-presenters can mirror the exact view
      const el = presentationContainerRef.current;
      const vw = el?.clientWidth || 0;
      const vh = el?.clientHeight || 0;
      socketRef.current.emit('presentation-start', { roomId, files, viewportWidth: vw, viewportHeight: vh });
    }
  }, [roomId]);

  const stopPresentation = useCallback(() => {
    setPresentationFiles([]);
    setPresentationIndex(0);
    setPresentationZoom(1);
    setIsPresenting(false);
    // Restore local camera to main video
    if (localVideoRef.current) {
      if (virtualBgStreamRef.current) localVideoRef.current.srcObject = virtualBgStreamRef.current;
      else if (localStreamRef.current) localVideoRef.current.srcObject = localStreamRef.current;
    }
    if (socketRef.current) {
      socketRef.current.emit('presentation-stop', { roomId });
    }
  }, [roomId]);

  const updatePresentationIndex = useCallback((newIndex) => {
    if (!isPresenting) return;
    setPresentationIndex(newIndex);
    iframeReadyRef.current = false;
    if (socketRef.current) {
      socketRef.current.emit('presentation-update', { roomId, currentIndex: newIndex });
    }
  }, [roomId, isPresenting]);

  const updatePresentationZoom = useCallback((newZoom) => {
    if (!isPresenting) return;
    const clamped = Math.max(0.5, Math.min(3, newZoom));
    setPresentationZoom(clamped);
    if (socketRef.current) {
      socketRef.current.emit('presentation-update', { roomId, zoom: clamped });
    }
  }, [roomId, isPresenting]);

  // Presenter: send viewport size updates on resize
  useEffect(() => {
    if (!isPresenting) return;
    const el = presentationContainerRef.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      const { width, height } = entries[0].contentRect;
      if (socketRef.current && width > 0 && height > 0) {
        socketRef.current.emit('presentation-update', {
          roomId, viewportWidth: Math.round(width), viewportHeight: Math.round(height)
        });
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [isPresenting, roomId]);

  // Non-presenter: track own container size to compute mirror scale
  useEffect(() => {
    const el = mirrorOuterRef.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      const { width, height } = entries[0].contentRect;
      setMirrorContainerSize({ w: width, h: height });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [remotePresentation]);

  // Track whether iframe content is ready for scroll operations
  const iframeReadyRef = useRef(false);
  const remoteScrollRef = useRef({ top: 0, left: 0 });

  // Iframe load handler: attach scroll listener for presenter
  const handleIframeLoad = useCallback(() => {
    const iframe = presentationIframeRef.current;
    if (!iframe) return;
    iframeReadyRef.current = true;
    try {
      const win = iframe.contentWindow;
      const doc = iframe.contentDocument;
      if (!win || !doc) return;

      if (isPresenting) {
        // Presenter: capture scroll events inside iframe and send to server
        const onScroll = () => {
          const y = win.pageYOffset ?? doc.documentElement.scrollTop ?? 0;
          const x = win.pageXOffset ?? doc.documentElement.scrollLeft ?? 0;
          const totalH = Math.max(doc.documentElement.scrollHeight, doc.body.scrollHeight);
          const totalW = Math.max(doc.documentElement.scrollWidth, doc.body.scrollWidth);
          const maxY = totalH - win.innerHeight;
          const maxX = totalW - win.innerWidth;
          const topRatio = maxY > 0 ? y / maxY : 0;
          const leftRatio = maxX > 0 ? x / maxX : 0;

          if (presentationScrollThrottleRef.current) return;
          presentationScrollThrottleRef.current = setTimeout(() => {
            presentationScrollThrottleRef.current = null;
            if (socketRef.current) {
              socketRef.current.emit('presentation-update', {
                roomId, scrollTop: topRatio, scrollLeft: leftRatio
              });
            }
          }, 50);
        };
        win.addEventListener('scroll', onScroll, true);
        doc.addEventListener('scroll', onScroll, true);

        // Presenter: capture pointer events inside iframe for cursor sharing
        const iframeCoordsToPercent = (ex, ey) => {
          // Use iframe's CSS (pre-transform) viewport size for accurate mapping
          const vw = doc.documentElement.clientWidth || iframe.clientWidth || 1;
          const vh = doc.documentElement.clientHeight || iframe.clientHeight || 1;
          return {
            x: Math.max(0, Math.min(100, (ex / vw) * 100)),
            y: Math.max(0, Math.min(100, (ey / vh) * 100))
          };
        };
        const onIframePointerMove = (e) => {
          if (cursorThrottleRef.current) return;
          const { x, y } = iframeCoordsToPercent(e.clientX, e.clientY);
          const drag = presenterDragRef.current;
          if (socketRef.current) {
            socketRef.current.emit('presentation-cursor', {
              roomId, x, y, visible: true, dragging: drag.dragging,
              dragStart: drag.dragging ? drag.start : undefined
            });
          }
          cursorThrottleRef.current = setTimeout(() => { cursorThrottleRef.current = null; }, 50);
        };
        const onIframePointerDown = (e) => {
          if (e.button !== 0) return;
          const { x, y } = iframeCoordsToPercent(e.clientX, e.clientY);
          presenterDragRef.current = { dragging: true, start: { x, y } };
        };
        const onIframePointerUp = () => {
          presenterDragRef.current = { dragging: false, start: null };
        };
        doc.addEventListener('pointermove', onIframePointerMove);
        doc.addEventListener('pointerdown', onIframePointerDown);
        doc.addEventListener('pointerup', onIframePointerUp);
      } else {
        // Non-presenter: apply any pending scroll position now that iframe is ready
        applyIframeScroll(remoteScrollRef.current.top, remoteScrollRef.current.left);
      }
    } catch (e) { console.warn('[Presentation] iframe access error:', e); }
  }, [roomId, isPresenting]);

  // Helper to apply scroll to iframe
  const applyIframeScroll = useCallback((topRatio, leftRatio) => {
    const iframe = presentationIframeRef.current;
    if (!iframe) return;
    try {
      const win = iframe.contentWindow;
      const doc = iframe.contentDocument;
      if (!win || !doc) return;
      const totalH = Math.max(doc.documentElement.scrollHeight || 0, doc.body?.scrollHeight || 0);
      const totalW = Math.max(doc.documentElement.scrollWidth || 0, doc.body?.scrollWidth || 0);
      const maxY = totalH - win.innerHeight;
      const maxX = totalW - win.innerWidth;
      if (maxY > 0 || maxX > 0) {
        win.scrollTo({ left: leftRatio * Math.max(0, maxX), top: topRatio * Math.max(0, maxY), behavior: 'auto' });
      }
    } catch (e) { /* cross-origin */ }
  }, []);

  // Presenter scroll handler for outer container (zoomed images)
  const handlePresentationScroll = useCallback((e) => {
    if (!isPresenting) return;
    const el = e.target;
    if (el !== presentationContainerRef.current) return;
    const maxTop = el.scrollHeight - el.clientHeight;
    const maxLeft = el.scrollWidth - el.clientWidth;
    const topRatio = maxTop > 0 ? el.scrollTop / maxTop : 0;
    const leftRatio = maxLeft > 0 ? el.scrollLeft / maxLeft : 0;
    if (presentationScrollThrottleRef.current) return;
    presentationScrollThrottleRef.current = setTimeout(() => {
      presentationScrollThrottleRef.current = null;
      if (socketRef.current) {
        socketRef.current.emit('presentation-update', {
          roomId, scrollTop: topRatio, scrollLeft: leftRatio
        });
      }
    }, 50);
  }, [roomId, isPresenting]);

  // Apply remote scroll to non-presenter
  useEffect(() => {
    if (isPresenting || !remotePresentation) return;
    const topRatio = remotePresentation.scrollTop ?? 0;
    const leftRatio = remotePresentation.scrollLeft ?? 0;
    remoteScrollRef.current = { top: topRatio, left: leftRatio };

    // Apply to iframe
    if (iframeReadyRef.current) {
      applyIframeScroll(topRatio, leftRatio);
    }

    // Apply to outer container (zoomed images)
    const el = presentationContainerRef.current;
    if (el) {
      const maxTop = el.scrollHeight - el.clientHeight;
      const maxLeft = el.scrollWidth - el.clientWidth;
      el.scrollTop = topRatio * maxTop;
      el.scrollLeft = leftRatio * maxLeft;
    }
  }, [isPresenting, remotePresentation?.scrollTop, remotePresentation?.scrollLeft, applyIframeScroll]);

  // ── Presenter cursor & drag: listen on document, calc relative to content wrapper ──
  useEffect(() => {
    if (!isPresenting) {
      setCursorDebug('not presenting');
      return;
    }
    setCursorDebug('effect ran, attaching listeners');

    const getRect = () => {
      // Use content wrapper if available, otherwise fall back to container
      const content = presentationContentRef.current;
      if (content) return content.getBoundingClientRect();
      const el = presentationContainerRef.current;
      return el ? el.getBoundingClientRect() : null;
    };

    const onPointerMove = (e) => {
      const rect = getRect();
      if (!rect) return;
      if (cursorThrottleRef.current) return;
      if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) return;
      const x = Math.max(0, Math.min(100, ((e.clientX - rect.left) / rect.width) * 100));
      const y = Math.max(0, Math.min(100, ((e.clientY - rect.top) / rect.height) * 100));

      const drag = presenterDragRef.current;
      if (socketRef.current) {
        socketRef.current.emit('presentation-cursor', {
          roomId, x, y, visible: true, dragging: drag.dragging,
          dragStart: drag.dragging ? drag.start : undefined
        });
      }
      cursorThrottleRef.current = setTimeout(() => { cursorThrottleRef.current = null; }, 16);
    };

    const onPointerDown = (e) => {
      if (e.button !== 0) return;
      const rect = getRect();
      if (!rect) return;
      if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) return;
      const x = Math.max(0, Math.min(100, ((e.clientX - rect.left) / rect.width) * 100));
      const y = Math.max(0, Math.min(100, ((e.clientY - rect.top) / rect.height) * 100));
      presenterDragRef.current = { dragging: true, start: { x, y } };
    };

    const onPointerUp = () => {
      presenterDragRef.current = { dragging: false, start: null };
    };

    document.addEventListener('pointermove', onPointerMove);
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('pointerup', onPointerUp);
    return () => {
      document.removeEventListener('pointermove', onPointerMove);
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('pointerup', onPointerUp);
      if (cursorThrottleRef.current) { clearTimeout(cursorThrottleRef.current); cursorThrottleRef.current = null; }
    };
  }, [isPresenting, roomId]);

  const handlePresentationFileSelect = useCallback(async (e) => {
    const selectedFiles = Array.from(e.target.files || []);
    if (!selectedFiles.length) return;
    const formData = new FormData();
    selectedFiles.forEach((f) => formData.append('files', f));
    try {
      const res = await fetch('/api/presentation/upload', { method: 'POST', body: formData });
      if (!res.ok) throw new Error('Upload failed');
      const data = await res.json();
      startPresentation(data.files); // [{ name, url }]
    } catch (err) {
      console.error('[Presentation] Upload error:', err);
    }
    e.target.value = '';
  }, [startPresentation]);

  // ─── Screen share ───
  const toggleScreenShare = useCallback(async () => {
    const removeScreenTrackFromPeers = () => {
      peerConnectionsRef.current.forEach((pc, sid) => {
        const sender = screenSendersRef.current.get(sid);
        if (sender) { try { pc.removeTrack(sender); } catch (_) {} }
        screenSendersRef.current.delete(sid);
      });
    };

    const renegotiateAll = async () => {
      for (const [sid, pc] of peerConnectionsRef.current) {
        try {
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          if (socketRef.current) socketRef.current.emit('offer', { to: sid, offer });
        } catch (err) { console.error('[WebRTC] Renegotiation error:', err); }
      }
    };

    const stopScreenShare = async () => {
      if (screenStreamRef.current) {
        screenStreamRef.current.getTracks().forEach((t) => t.stop());
        screenStreamRef.current = null;
      }
      removeScreenTrackFromPeers();
      // Restore local display to camera
      if (localVideoRef.current) {
        if (virtualBgStreamRef.current) localVideoRef.current.srcObject = virtualBgStreamRef.current;
        else if (localStreamRef.current) localVideoRef.current.srcObject = localStreamRef.current;
      }
      setIsScreenSharing(false);
      if (socketRef.current) socketRef.current.emit('screen-share-stop', { roomId });
      await renegotiateAll();
    };

    if (isScreenSharing) {
      await stopScreenShare();
      return;
    }
    try {
      const screenStream = await navigator.mediaDevices.getDisplayMedia({ video: { cursor: 'always', displaySurface: 'monitor' }, audio: false });
      screenStreamRef.current = screenStream;
      const screenTrack = screenStream.getVideoTracks()[0];
      // Add screen track to all peer connections (camera track stays)
      peerConnectionsRef.current.forEach((pc, sid) => {
        const sender = pc.addTrack(screenTrack, screenStream);
        screenSendersRef.current.set(sid, sender);
      });
      if (localVideoRef.current) localVideoRef.current.srcObject = screenStream;
      screenTrack.onended = () => stopScreenShare();
      setIsScreenSharing(true);
      if (socketRef.current) socketRef.current.emit('screen-share-start', { roomId });
      await renegotiateAll();
    } catch (err) { console.error('Screen share failed:', err); }
  }, [isScreenSharing, roomId]);

  // ─── Virtual Background ───
  const startVirtualBackground = useCallback(async (preset) => {
    if (!localStreamRef.current) return;
    try {
      if (!window.SelfieSegmentation) {
        await new Promise((resolve, reject) => { const s = document.createElement('script'); s.src = 'https://cdn.jsdelivr.net/npm/@mediapipe/selfie_segmentation/selfie_segmentation.js'; s.onload = resolve; s.onerror = reject; document.head.appendChild(s); });
        await new Promise((resolve, reject) => { const s = document.createElement('script'); s.src = 'https://cdn.jsdelivr.net/npm/@mediapipe/camera_utils/camera_utils.js'; s.onload = resolve; s.onerror = reject; document.head.appendChild(s); });
      }
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (preset.type === 'image' && preset.url) {
        const img = new Image(); img.crossOrigin = 'anonymous';
        await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = preset.url; });
        bgImageRef.current = img;
      }
      const seg = new window.SelfieSegmentation({ locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/selfie_segmentation/${file}` });
      seg.setOptions({ modelSelection: 1, selfieMode: false });
      seg.onResults((results) => {
        canvas.width = results.image.width; canvas.height = results.image.height;
        ctx.save();
        if (preset.type === 'blur') { ctx.filter = `blur(${VIRTUAL_BG_BLUR_PX}px)`; ctx.drawImage(results.image, 0, 0, canvas.width, canvas.height); ctx.filter = 'none'; }
        else if (bgImageRef.current) { ctx.drawImage(bgImageRef.current, 0, 0, canvas.width, canvas.height); }
        ctx.globalCompositeOperation = 'destination-out'; ctx.drawImage(results.segmentationMask, 0, 0, canvas.width, canvas.height);
        ctx.globalCompositeOperation = 'destination-over'; ctx.drawImage(results.image, 0, 0, canvas.width, canvas.height); ctx.restore();
      });
      await seg.initialize(); segmentationRef.current = seg;
      const video = document.createElement('video'); video.srcObject = localStreamRef.current; video.autoplay = true; video.playsInline = true; await video.play();
      virtualBgInputVideoRef.current = video;
      canvas.width = video.videoWidth || 640; canvas.height = video.videoHeight || 480;
      const processFrame = async () => { if (!segmentationRef.current) return; try { await segmentationRef.current.send({ image: video }); } catch (_) {} animFrameRef.current = requestAnimationFrame(processFrame); };
      animFrameRef.current = requestAnimationFrame(processFrame);
      const canvasStream = canvas.captureStream(30); const canvasTrack = canvasStream.getVideoTracks()[0];
      virtualBgVideoTrackRef.current = canvasTrack;
      virtualBgStreamRef.current = canvasStream;
      peerConnectionsRef.current.forEach((pc) => { const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video'); if (sender) sender.replaceTrack(canvasTrack); });
      if (localVideoRef.current) localVideoRef.current.srcObject = canvasStream;
      setIsVirtualBackgroundEnabled(true);
    } catch (err) { console.error('Virtual background error:', err); }
  }, []);

  useEffect(() => {
    startVirtualBackgroundRef.current = startVirtualBackground;
  }, [startVirtualBackground]);

  const stopVirtualBackground = useCallback(() => {
    if (animFrameRef.current) { cancelAnimationFrame(animFrameRef.current); animFrameRef.current = null; }
    if (segmentationRef.current) { segmentationRef.current.close(); segmentationRef.current = null; }
    virtualBgVideoTrackRef.current = null;
    if (virtualBgInputVideoRef.current) {
      virtualBgInputVideoRef.current.srcObject = null;
      virtualBgInputVideoRef.current = null;
    }
    if (virtualBgStreamRef.current) {
      virtualBgStreamRef.current.getTracks().forEach((t) => t.stop());
      virtualBgStreamRef.current = null;
    }
    if (localStreamRef.current) {
      const videoTrack = localStreamRef.current.getVideoTracks()[0];
      if (videoTrack) peerConnectionsRef.current.forEach((pc) => { const s = pc.getSenders().find((s) => s.track && s.track.kind === 'video'); if (s) s.replaceTrack(videoTrack); });
      if (localVideoRef.current) localVideoRef.current.srcObject = localStreamRef.current;
    }
    setIsVirtualBackgroundEnabled(false);
  }, []);

  const handleVBPreset = useCallback((preset) => {
    setVirtualBackgroundPreset(preset);
    if (isVirtualBackgroundEnabled) stopVirtualBackground();
    startVirtualBackground(preset);
    setShowVBMenu(false);
  }, [isVirtualBackgroundEnabled, stopVirtualBackground, startVirtualBackground]);

  const handleCustomBGUpload = useCallback((e) => {
    const file = e.target.files?.[0]; if (!file) return;
    if (file.size > MAX_CUSTOM_BG_SIZE) { alert('이미지는 5MB 이하만 가능합니다.'); return; }
    const reader = new FileReader();
    reader.onload = () => { const url = reader.result; const preset = { id: `custom-${Date.now()}`, label: file.name.slice(0, 10), type: 'image', url }; setCustomBackgrounds((prev) => [...prev, preset]); handleVBPreset(preset); };
    reader.readAsDataURL(file); e.target.value = '';
  }, [handleVBPreset]);

  // ─── Chat ───
  const sendMessage = useCallback(() => {
    if (!newMessage.trim() || !socketRef.current) return;
    socketRef.current.emit('chat-message', { roomId, message: newMessage, userName, type: 'text' });
    setNewMessage('');
  }, [newMessage, roomId, userName]);

  const handleChatInputKeyDown = useCallback((e) => {
    if (e.key !== 'Enter') return;
    if (chatInputComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    sendMessage();
  }, [sendMessage]);

  // ─── Voice recording (with real-time text) ───
  const startVoiceRecording = useCallback(async () => {
    if (isRecordingStarting || isRecording) return;
    if (!hasMicrophone) {
      alert('마이크 장치가 감지되지 않습니다. 시스템 입력 장치를 연결한 뒤 다시 시도해주세요.');
      return;
    }
    if (typeof MediaRecorder === 'undefined') {
      alert('이 브라우저는 음성 녹음을 지원하지 않습니다.');
      return;
    }
    setIsRecordingStarting(true);
    let stream;
    let recordingError = null;
    try {
      // Prefer existing meeting audio track to avoid second-capture errors on desktop.
      const existingAudioTrack = localStreamRef.current?.getAudioTracks?.()[0];
      if (existingAudioTrack && existingAudioTrack.readyState === 'live' && !existingAudioTrack.muted) {
        const recordingTrack = existingAudioTrack.clone();
        // Recording should still capture voice even when meeting mic is muted.
        recordingTrack.enabled = true;
        stream = new MediaStream([recordingTrack]);
      } else {
        try {
          stream = await getAudioStreamForRecording();
        } catch (err) {
          recordingError = err;
          throw err;
        }
      }
      const recorderOptions = getSupportedAudioRecorderOptions();
      mediaRecorderRef.current = recorderOptions
        ? new MediaRecorder(stream, recorderOptions)
        : new MediaRecorder(stream);
      audioChunksRef.current = [];
      voiceTranscriptRef.current = '';
      recordingFinalTranscriptRef.current = '';
      setRecordingLiveText('');

      mediaRecorderRef.current.ondataavailable = (event) => {
        if (event.data.size > 0) audioChunksRef.current.push(event.data);
      };

      mediaRecorderRef.current.onstop = async () => {
        const finalDuration = recordingTimeRef.current;
        const audioBlob = new Blob(audioChunksRef.current, { type: 'audio/webm' });
        if (audioBlob.size === 0) {
          alert('녹음 데이터가 비어 있습니다. 마이크 권한/입력 장치를 확인한 뒤 다시 시도해주세요.');
          stream.getTracks().forEach((t) => t.stop());
          setRecordingLiveText('');
          recordingTimeRef.current = 0;
          setRecordingTime(0);
          return;
        }
        const arrayBuffer = await audioBlob.arrayBuffer();
        const base64Audio = arrayBufferToBase64(arrayBuffer);
        if (socketRef.current) {
          socketRef.current.emit('chat-message', {
            roomId, message: base64Audio, userName,
            type: 'voice', duration: finalDuration,
            transcript: voiceTranscriptRef.current.trim(),
          });
        }
        stream.getTracks().forEach((t) => t.stop());
        setRecordingLiveText('');
        recordingTimeRef.current = 0;
        setRecordingTime(0);
      };

      setRecordingTime(0);
      recordingTimeRef.current = 0;
      recordingTimerRef.current = setInterval(() => {
        recordingTimeRef.current += 1;
        setRecordingTime(recordingTimeRef.current);
      }, 1000);

      // Speech recognition during recording → show real-time text
      const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (SpeechRecognition) {
        const recognition = new SpeechRecognition();
        recognition.lang = 'ko-KR';
        recognition.continuous = true;
        recognition.interimResults = true;
        recognition.onresult = (event) => {
          let fullFinalText = '';
          let interimText = '';
          for (let i = 0; i < event.results.length; i++) {
            const t = event.results[i][0].transcript;
            if (event.results[i].isFinal) {
              fullFinalText += t + ' ';
            } else {
              interimText += t;
            }
          }
          const incrementalFinal = getIncrementalTranscript(recordingFinalTranscriptRef.current, fullFinalText);
          if (incrementalFinal) {
            voiceTranscriptRef.current += `${incrementalFinal} `;
          }
          recordingFinalTranscriptRef.current = normalizeTranscriptText(fullFinalText);
          // Show accumulated final + current interim for real-time display
          const liveText = (voiceTranscriptRef.current + interimText).trimStart();
          setRecordingLiveText(liveText);
          setNewMessage(liveText);
        };
        recognition.onerror = () => {};
        recognition.onend = () => {
          // auto restart if still recording
          if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
            try { recognition.start(); } catch (_) {}
          }
        };
        recognition.start();
        recognitionRef.current = recognition;
      }

      mediaRecorderRef.current.start(1000);
      setIsRecording(true);
      setIsRecordingStarting(false);
      setHasMicrophone(true);
      if (socketRef.current) socketRef.current.emit('user-status', { roomId, listening: false, recording: true, transcribing: false });
    } catch (err) {
      console.error('Recording failed:', err);
      if (stream) stream.getTracks().forEach((t) => t.stop());
      const reason = err?.name || recordingError?.name || 'UnknownError';
      if (reason === 'NotFoundError') {
        setHasMicrophone(false);
        alert('음성 녹음을 시작할 수 없습니다. 마이크 입력 장치를 찾지 못했습니다.(NotFoundError)');
      } else {
        alert(`음성 녹음을 시작할 수 없습니다. (${reason})`);
      }
      setIsRecording(false);
      setIsRecordingStarting(false);
    }
  }, [roomId, userName, isRecordingStarting, isRecording, hasMicrophone]);

  const stopVoiceRecording = useCallback(() => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try { mediaRecorderRef.current.requestData(); } catch (_) {}
      mediaRecorderRef.current.stop();
    }
    if (recordingTimerRef.current) { clearInterval(recordingTimerRef.current); recordingTimerRef.current = null; }
    if (recognitionRef.current) { try { recognitionRef.current.stop(); } catch (_) {} recognitionRef.current = null; }
    setIsRecording(false);
    setIsRecordingStarting(false);
    if (socketRef.current) socketRef.current.emit('user-status', { roomId, listening: false, recording: false, transcribing: false });
  }, [roomId]);

  // ─── Live transcription (with interim display) ───
  const toggleLiveTranscription = useCallback(() => {
    if (isLiveTranscribing) {
      if (liveRecognitionRef.current) { try { liveRecognitionRef.current.stop(); } catch (_) {} liveRecognitionRef.current = null; }
      setIsLiveTranscribing(false);
      setInterimTranscript('');
      liveFinalTranscriptRef.current = '';
      liveSessionIdRef.current = '';
      if (socketRef.current) {
        socketRef.current.emit('transcription-state', { roomId, active: false });
        socketRef.current.emit('user-status', { roomId, listening: false, recording: false, transcribing: false });
      }
      return;
    }

    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) { alert('이 브라우저는 음성 인식을 지원하지 않습니다.'); return; }

    const recognition = new SpeechRecognition();
    recognition.lang = 'ko-KR';
    recognition.continuous = true;
    recognition.interimResults = true;
    liveFinalTranscriptRef.current = '';
    liveSessionIdRef.current = uuidv4();

    recognition.onresult = (event) => {
      let fullFinalTranscript = '';
      let interim = '';
      for (let i = 0; i < event.results.length; i++) {
        const t = event.results[i][0].transcript;
        if (event.results[i].isFinal) {
          fullFinalTranscript += t + ' ';
        } else {
          interim += t;
        }
      }
      // Show interim text immediately
      setInterimTranscript(interim);

      const incrementalFinal = getIncrementalTranscript(liveFinalTranscriptRef.current, fullFinalTranscript);
      liveFinalTranscriptRef.current = normalizeTranscriptText(fullFinalTranscript);
      if (incrementalFinal) {
        const entry = {
          userName, text: incrementalFinal,
          timestamp: new Date().toISOString(), socketId: 'self', receivedAt: Date.now(), sessionId: liveSessionIdRef.current,
        };
        setLiveTranscript((prev) => mergeTranscriptEntry(prev, entry));
        setInterimTranscript('');
        // Broadcast to others
        if (socketRef.current) {
          socketRef.current.emit('live-transcript', { roomId, userName, text: incrementalFinal, timestamp: entry.timestamp, sessionId: liveSessionIdRef.current });
        }
      }
    };

    recognition.onend = () => {
      // Auto restart
      if (liveRecognitionRef.current) {
        try { recognition.start(); } catch (_) {}
      }
    };

    recognition.onerror = (e) => { if (e.error !== 'no-speech') console.error('Recognition error:', e.error); };

    recognition.start();
    liveRecognitionRef.current = recognition;
    setIsLiveTranscribing(true);
    setIsTranscriptOpen(true); // auto-open panel
    if (isMobileDevice()) setIsChatOpen(false);

    if (socketRef.current) {
      socketRef.current.emit('transcription-state', { roomId, active: true });
      socketRef.current.emit('user-status', { roomId, listening: false, recording: false, transcribing: true });
    }
  }, [isLiveTranscribing, roomId, userName]);

  // ─── Meeting minutes ───
  const generateMinutes = useCallback(async () => {
    const minutesContent = messages
      .filter((m) => m.type === 'text' || m.transcript)
      .map((m) => { const time = new Date(m.timestamp).toLocaleTimeString('ko-KR'); const text = m.type === 'text' ? m.message : m.transcript; return `[${time}] ${m.userName}: ${text}`; })
      .join('\n');
    const transcriptContent = liveTranscript
      .map((t) => { const time = new Date(t.timestamp).toLocaleTimeString('ko-KR'); return `[${time}] ${t.userName}: ${t.text}`; })
      .join('\n');
    const fullMinutes = `# 회의록\n\n## 회의 정보\n- 방 ID: ${roomId}\n- 작성자: ${userName}\n- 작성일시: ${new Date().toLocaleString('ko-KR')}\n- 참가자: ${participants.map((p) => p.userName).join(', ')}\n\n## 채팅 내용\n\n${minutesContent || '(채팅 내용 없음)'}\n\n## 실시간 전사\n\n${transcriptContent || '(전사 내용 없음)'}\n\n---\n*자동 생성된 회의록*`;
    try {
      const response = await fetch('/api/minutes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ roomId, userName, content: fullMinutes, format: 'md' }) });
      if (!response.ok) throw new Error(`minutes_save_failed_${response.status}`);

      const data = await response.json();
      if (!data?.url) throw new Error('minutes_url_missing');

      try {
        const fileRes = await fetch(data.url);
        if (!fileRes.ok) throw new Error(`minutes_download_failed_${fileRes.status}`);
        const blob = await fileRes.blob();
        downloadBlob(blob, data.filename || `minutes-${roomId || 'room'}.md`);
      } catch (downloadErr) {
        console.warn('Minutes remote download failed. Falling back to local blob:', downloadErr);
        downloadBlob(new Blob([fullMinutes], { type: 'text/markdown;charset=utf-8;' }), data.filename || `minutes-${roomId || 'room'}.md`);
      }
    } catch (err) {
      console.error('Minutes save error:', err);
      downloadBlob(new Blob([fullMinutes], { type: 'text/markdown;charset=utf-8;' }), `minutes-${roomId || 'room'}.md`);
    }
  }, [messages, liveTranscript, roomId, userName, participants]);

  // ─── Chat export ───
  const exportChatHistory = useCallback(() => {
    const translatedMessages = messages.map((m) => ({ 시간: m.timestamp, 사용자ID: m.userId, 사용자: m.userName, 유형: m.type === 'voice' ? '음성' : '텍스트', 메시지: m.type === 'text' ? m.message : '', 녹음시간초: m.duration || 0, 음성인식텍스트: m.transcript || '', 오디오URL: m.audioUrl || '' }));
    const data = JSON.stringify(translatedMessages, null, 2);
    downloadBlob(new Blob([data], { type: 'application/json' }), `chat-${roomId || 'room'}.json`);
  }, [messages, roomId]);

  const exportChatHistoryCsv = useCallback(() => {
    const header = ['시간', '사용자', '유형', '메시지', '녹음시간(초)', '음성인식텍스트', '오디오URL'];
    const rows = messages.map((m) => [m.timestamp || '', m.userName || '', m.type === 'voice' ? '음성' : '텍스트', typeof m.message === 'string' && m.type === 'text' ? m.message.replace(/"/g, '""') : '', m.duration || 0, typeof m.transcript === 'string' ? m.transcript.replace(/"/g, '""') : '', m.audioUrl || '']);
    const csv = [header.join(','), ...rows.map((r) => r.map((v) => `"${String(v)}"`).join(','))].join('\n');
    downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8;' }), `chat-${roomId || 'room'}.csv`);
  }, [messages, roomId]);

  // ─── Audio playback ───
  const playAudio = useCallback((audioUrl, msgId) => {
    if (playingAudioId === msgId) { if (audioElRef.current) { audioElRef.current.pause(); audioElRef.current = null; } setPlayingAudioId(null); return; }
    if (audioElRef.current) audioElRef.current.pause();
    const audio = new Audio(audioUrl); audio.onended = () => setPlayingAudioId(null); audio.play(); audioElRef.current = audio; setPlayingAudioId(msgId);
  }, [playingAudioId]);

  // ─── Admin ───
  const fetchAdminRooms = useCallback(async () => { try { const res = await fetch('/api/chat'); const data = await res.json(); setAdminRooms(data.rooms || []); } catch (err) { console.error(err); } }, []);
  const fetchRoomMessages = useCallback(async (rid) => { try { const res = await fetch(`/api/chat/${rid}`); const data = await res.json(); setAdminMessages(data.messages || []); setAdminSelectedRoom(rid); } catch (err) { console.error(err); } }, []);
  const clearRoomMessages = useCallback(async (rid) => { if (!confirm(`'${rid}' 방의 채팅 기록을 삭제하시겠습니까?`)) return; try { await fetch(`/api/chat/${rid}`, { method: 'DELETE' }); fetchAdminRooms(); if (adminSelectedRoom === rid) setAdminMessages([]); } catch (err) { console.error(err); } }, [fetchAdminRooms, adminSelectedRoom]);

  // ─── Touch gestures ───
  const handleTouchStart = (e) => { const touch = e.touches?.[0]; if (!touch) return; touchStartYRef.current = touch.clientY; touchDeltaYRef.current = 0; };
  const handleTouchMove = (e) => { const touch = e.touches?.[0]; if (!touch) return; touchDeltaYRef.current = touch.clientY - touchStartYRef.current; };
  const handleTouchEnd = (closeFn) => { if (touchDeltaYRef.current > 80) closeFn(); touchDeltaYRef.current = 0; };

  // ─── Keyboard shortcuts ───
  useEffect(() => {
    const handler = (e) => {
      if (!isInRoom) return;
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
      const key = e.key.toLowerCase();
      if (e.code === 'Space' && !e.ctrlKey && !e.metaKey) { e.preventDefault(); toggleAudio(); }
      else if ((e.ctrlKey || e.metaKey) && key === 'd') { e.preventDefault(); toggleVideo(); }
      else if ((e.ctrlKey || e.metaKey) && key === 'e') { e.preventDefault(); toggleScreenShare(); }
      else if ((e.ctrlKey || e.metaKey) && key === 'm') {
        e.preventDefault();
        if (!isChatOpen) setIsChatOpen(true);
        if (isMobileDevice()) setIsTranscriptOpen(false);
        if (isRecording) stopVoiceRecording();
        else startVoiceRecording();
      }
      else if ((e.ctrlKey || e.metaKey) && key === 'b') {
        e.preventDefault();
        setIsTranscriptOpen(true);
        if (isMobileDevice()) setIsChatOpen(false);
        toggleLiveTranscription();
      }
      // Presentation: arrow keys for page navigation (presenter only)
      if (isPresenting) {
        const ap = { idx: presentationIndex, len: presentationFiles.length, zoom: presentationZoom };
        if (e.code === 'ArrowLeft') { e.preventDefault(); updatePresentationIndex(Math.max(0, ap.idx - 1)); }
        else if (e.code === 'ArrowRight') { e.preventDefault(); updatePresentationIndex(Math.min(ap.len - 1, ap.idx + 1)); }
        else if ((e.code === 'Equal' || e.code === 'NumpadAdd') && (e.ctrlKey || e.metaKey)) { e.preventDefault(); updatePresentationZoom(ap.zoom + 0.25); }
        else if ((e.code === 'Minus' || e.code === 'NumpadSubtract') && (e.ctrlKey || e.metaKey)) { e.preventDefault(); updatePresentationZoom(ap.zoom - 0.25); }
        else if (e.code === 'Escape') { e.preventDefault(); stopPresentation(); }
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [isInRoom, isChatOpen, isRecording, startVoiceRecording, stopVoiceRecording, toggleAudio, toggleVideo, toggleScreenShare, toggleLiveTranscription, isPresenting, presentationIndex, presentationFiles.length, presentationZoom, remotePresentation, updatePresentationIndex, updatePresentationZoom, stopPresentation]);

  // Whether any remote participant is currently screen sharing
  const remoteScreenSharing = participants.some(p => p.isScreenSharing);

  // Auto-pin the presenter/screen-sharer's face tile
  useEffect(() => {
    // Local user is screen sharing or presenting → pin self
    if (isScreenSharing || isPresenting) {
      setPinnedParticipant('local');
      setPinnedPosition({ xPct: 2, yPct: 2 });
      if (socketRef.current) {
        socketRef.current.emit('pin-participant', {
          roomId,
          pinnedId: socketRef.current.id,
          position: { xPct: 2, yPct: 2 }
        });
      }
      return;
    }
    // Remote user is screen sharing → pin them
    const screenSharer = participants.find(p => p.isScreenSharing);
    if (screenSharer) {
      setPinnedParticipant(screenSharer.socketId);
      setPinnedPosition({ xPct: 2, yPct: 2 });
      return;
    }
    // Remote user is presenting → find presenter in participants
    if (remotePresentation) {
      const presenter = participants.find(p => p.userName === remotePresentation.presenterName);
      if (presenter) {
        setPinnedParticipant(presenter.socketId);
        setPinnedPosition({ xPct: 2, yPct: 2 });
      }
      return;
    }
    // Nothing active → clear auto-pin (only if it was auto-pinned, not manually dragged)
  }, [isScreenSharing, isPresenting, remotePresentation, participants, roomId]);

  // Re-attach the proper local stream whenever the video element changes (lobby -> room transition or screen share toggle).
  useEffect(() => {
    if (!localVideoRef.current) return;
    if (isScreenSharing && screenStreamRef.current) {
      localVideoRef.current.srcObject = screenStreamRef.current;
      return;
    }
    if (isVirtualBackgroundEnabled && virtualBgStreamRef.current) {
      localVideoRef.current.srcObject = virtualBgStreamRef.current;
      return;
    }
    if (localStreamRef.current) {
      localVideoRef.current.srcObject = localStreamRef.current;
    }
  }, [isInRoom, isPreviewing, localStream, isScreenSharing, isVirtualBackgroundEnabled, remoteScreenSharing]);

  // Auto-scroll chat & transcript
  useEffect(() => { if (chatEndRef.current) chatEndRef.current.scrollIntoView({ behavior: 'smooth' }); }, [messages]);
  useEffect(() => { if (transcriptEndRef.current) transcriptEndRef.current.scrollIntoView({ behavior: 'smooth' }); }, [liveTranscript, interimTranscript]);

  // Cleanup on unmount
  useEffect(() => () => leaveRoom(), [leaveRoom]);

  useEffect(() => {
    refreshMicrophoneState();
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices?.addEventListener) return;
    mediaDevices.addEventListener('devicechange', refreshMicrophoneState);
    return () => mediaDevices.removeEventListener('devicechange', refreshMicrophoneState);
  }, [refreshMicrophoneState]);

  // Sync local video tile — always show camera (not screen share).
  // Runs only when inputs change; previous version had no dep array and
  // re-created a 500ms interval on every render, which caused a render storm
  // once 4+ participants joined.
  useEffect(() => {
    if (!localVideoTileRef.current) return;
    const cameraStream = (isVirtualBackgroundEnabled && virtualBgStreamRef.current)
      ? virtualBgStreamRef.current
      : localStreamRef.current;
    if (cameraStream && localVideoTileRef.current.srcObject !== cameraStream) {
      localVideoTileRef.current.srcObject = cameraStream;
    }
  }, [isInRoom, localStream, isVirtualBackgroundEnabled, isScreenSharing, isParticipantsOpen]);

  // Re-apply adaptive video encoding budget whenever the mesh size changes.
  // Only touches peer connections that have already finished negotiating.
  useEffect(() => {
    if (!isInRoom) return;
    const peers = peerConnectionsRef.current.size;
    if (peers === 0) return;
    const budget = getVideoBudget(peers);
    peerConnectionsRef.current.forEach((pc) => {
      if (pc.connectionState !== 'connected') return;
      pc.getSenders().forEach((sender) => {
        if (sender.track?.kind === 'video') applyVideoSenderParams(sender, budget);
      });
    });
  }, [participants.length, isInRoom]);

  // ─── Video grid layout ───
  const getGridCols = () => {
    const count = participants.length + 1;
    if (isMobileDevice()) return 'grid-cols-1';
    if (count <= 1) return 'grid-cols-1';
    if (count <= 2) return 'grid-cols-2';
    if (count <= 4) return 'grid-cols-2';
    if (count <= 6) return 'grid-cols-3';
    return 'grid-cols-4';
  };

  // ─── Compute margins for sidebars ───
  const mobile = isMobileDevice();

  // ─── RENDER ───

  // Admin page
  if (showAdminPage) {
    return (
      <div className="min-h-screen bg-gray-900 text-white p-6">
        <div className="max-w-5xl mx-auto">
          <div className="flex items-center justify-between mb-6">
            <h1 className="text-2xl font-bold">관리자 페이지</h1>
            <button onClick={() => setShowAdminPage(false)} className="px-4 py-2 bg-gray-700 rounded hover:bg-gray-600">돌아가기</button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            <div className="bg-gray-800 rounded-lg p-4">
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-lg font-semibold">방 목록</h2>
                <button onClick={fetchAdminRooms} className="text-sm px-3 py-1 bg-blue-600 rounded hover:bg-blue-500">새로고침</button>
              </div>
              {adminRooms.length === 0 ? <p className="text-gray-400 text-sm">방이 없습니다. 새로고침을 눌러주세요.</p> : (
                <div className="space-y-2">
                  {adminRooms.map((r) => (
                    <div key={r.roomId} className="flex items-center justify-between bg-gray-700 rounded p-3">
                      <div className="cursor-pointer flex-1" onClick={() => fetchRoomMessages(r.roomId)}>
                        <p className="font-medium">{r.roomId}</p>
                        <p className="text-xs text-gray-400">{r.count}개 메시지</p>
                      </div>
                      <button onClick={() => clearRoomMessages(r.roomId)} className="text-red-400 hover:text-red-300 text-sm ml-2">삭제</button>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="md:col-span-2 bg-gray-800 rounded-lg p-4">
              <h2 className="text-lg font-semibold mb-4">{adminSelectedRoom ? `${adminSelectedRoom} 채팅 기록` : '방을 선택하세요'}</h2>
              <div className="space-y-2 max-h-[70vh] overflow-y-auto">
                {adminMessages.map((m) => (
                  <div key={m.id} className="bg-gray-700 rounded p-3">
                    <div className="flex items-center gap-2 mb-1">
                      <span className="font-medium text-blue-400">{m.userName}</span>
                      <span className="text-xs text-gray-400">{new Date(m.timestamp).toLocaleString('ko-KR')}</span>
                      <span className={`text-xs px-2 py-0.5 rounded ${m.type === 'voice' ? 'bg-purple-600' : 'bg-green-600'}`}>{m.type === 'voice' ? '음성' : '텍스트'}</span>
                    </div>
                    {m.type === 'text' && <p className="text-sm">{m.message}</p>}
                    {m.type === 'voice' && m.transcript && <p className="text-sm text-gray-300 italic">{m.transcript}</p>}
                    {m.type === 'voice' && m.audioUrl && (
                      <button onClick={() => playAudio(m.audioUrl, m.id)} className="text-xs text-blue-400 hover:underline mt-1">{playingAudioId === m.id ? '정지' : '재생'}</button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Lobby
  if (!isInRoom) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-gray-900 via-blue-900 to-purple-900 flex items-center justify-center p-4">
        <div className="bg-gray-800/80 backdrop-blur-lg rounded-2xl shadow-2xl p-8 w-full max-w-md">
          <h1 className="text-3xl font-bold text-center text-white mb-2">화상회의</h1>
          <p className="text-gray-400 text-center mb-8">WebRTC Video Conference</p>
          <div className="relative w-full aspect-video bg-gray-900 rounded-xl overflow-hidden mb-6">
            <video ref={localVideoRef} autoPlay playsInline muted className={`w-full h-full object-cover ${isPreviewing ? 'mirror-video' : ''}`} />
            {!isPreviewing && (
              <div className="absolute inset-0 flex items-center justify-center">
                <div className="text-center">
                  <div className="w-20 h-20 rounded-full bg-gray-700 flex items-center justify-center mx-auto mb-3">
                    <svg className="w-10 h-10 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" /></svg>
                  </div>
                  <button onClick={startPreview} className="text-blue-400 hover:text-blue-300 text-sm">카메라 미리보기</button>
                </div>
              </div>
            )}
            {isPreviewing && (
              <button onClick={stopPreview} className="absolute top-2 right-2 bg-red-600/80 rounded-full p-1.5 hover:bg-red-500">
                <svg className="w-4 h-4 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            )}
          </div>
          {isPreviewing && (
            <div className="mb-4 relative flex items-center justify-center gap-2">
              <button
                onClick={() => { if (isVirtualBackgroundEnabled) stopVirtualBackground(); else setShowVBMenu((v) => !v); }}
                className={`px-3 py-2 rounded-lg text-sm transition ${isVirtualBackgroundEnabled ? 'bg-purple-600 hover:bg-purple-500 text-white' : 'bg-gray-700 hover:bg-gray-600 text-gray-100'}`}
              >
                {isVirtualBackgroundEnabled ? '가상 배경 해제' : '가상 배경'}
              </button>
              {showVBMenu && !isVirtualBackgroundEnabled && (
                <div className="absolute z-20 mt-14 bg-gray-700 rounded-lg p-3 shadow-xl w-64">
                  <p className="text-xs text-gray-300 mb-2">배경 선택</p>
                  <div className="grid grid-cols-2 gap-2">
                    {VIRTUAL_BG_PRESETS.map((p) => (
                      <button key={p.id} onClick={() => handleVBPreset(p)} className="text-xs bg-gray-600 hover:bg-gray-500 rounded p-2 text-white">
                        {p.label}
                      </button>
                    ))}
                    {customBackgrounds.map((p) => (
                      <button key={p.id} onClick={() => handleVBPreset(p)} className="text-xs bg-gray-600 hover:bg-gray-500 rounded p-2 text-white truncate">
                        {p.label}
                      </button>
                    ))}
                  </div>
                  <label className="block mt-2 text-xs text-center text-blue-400 cursor-pointer hover:text-blue-300">
                    이미지 업로드
                    <input type="file" accept="image/*" onChange={handleCustomBGUpload} className="hidden" />
                  </label>
                </div>
              )}
            </div>
          )}
          <div className="space-y-4">
            <div>
              <label className="block text-sm text-gray-300 mb-1">이름</label>
              <input type="text" value={userName} onChange={(e) => setUserName(e.target.value)} placeholder="이름을 입력하세요" className="w-full px-4 py-3 bg-gray-700 rounded-lg text-white placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-blue-500" onKeyDown={(e) => e.key === 'Enter' && roomId && userName && joinRoom()} />
            </div>
            <div>
              <label className="block text-sm text-gray-300 mb-1">방 ID</label>
              <input type="text" value={roomId} onChange={(e) => setRoomId(e.target.value)} placeholder="방 ID를 입력하세요" className="w-full px-4 py-3 bg-gray-700 rounded-lg text-white placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-blue-500" onKeyDown={(e) => e.key === 'Enter' && roomId && userName && joinRoom()} />
            </div>
            <button onClick={joinRoom} disabled={!roomId.trim() || !userName.trim()} className="w-full py-3 bg-blue-600 text-white rounded-lg font-semibold hover:bg-blue-500 disabled:opacity-50 disabled:cursor-not-allowed transition">회의 참여</button>
          </div>
          <div className="mt-6 text-center">
            <button onClick={() => { setShowAdminPage(true); fetchAdminRooms(); }} className="text-xs text-gray-500 hover:text-gray-300">관리자 페이지</button>
          </div>
        </div>
        <canvas ref={canvasRef} className="hidden" />
      </div>
    );
  }

  // ═══════════════════════════════════════
  // Meeting room
  // ═══════════════════════════════════════
  const filteredMessages = getFilteredMessages();

  return (
    <div className="h-screen bg-gray-900 flex flex-col overflow-hidden">
      {/* ── Header ── */}
      <div className="flex items-center justify-between px-4 py-2 bg-gray-800/90 border-b border-gray-700 shrink-0">
        <div className="flex items-center gap-3">
          <h1 className="text-white font-semibold text-sm">방: {roomId}</h1>
          <span className="text-gray-400 text-xs">{participants.length + 1}명 참여중</span>
        </div>
        <div className="flex items-center gap-2">
          {isLiveTranscribing && <span className="text-xs text-green-400 animate-pulse-recording">전사중</span>}
          {isRecording && <span className="text-xs text-red-400 animate-pulse-recording">녹음 {recordingTime}초</span>}
          <button onClick={leaveRoom} className="px-3 py-1.5 bg-red-600 text-white rounded-lg text-sm hover:bg-red-500 transition">나가기</button>
        </div>
      </div>

      {/* ── Main content ── */}
      <div className="flex-1 flex overflow-hidden relative">

        {/* ▸ LEFT: Participants sidebar */}
        {isParticipantsOpen && (
          <div
            className={`${mobile ? 'fixed inset-0 z-50' : 'w-52 shrink-0'} bg-gray-800 flex flex-col border-r border-gray-700`}
            onTouchStart={handleTouchStart} onTouchMove={handleTouchMove} onTouchEnd={() => handleTouchEnd(() => setIsParticipantsOpen(false))}
          >
            <div className="flex items-center justify-between p-3 border-b border-gray-700 shrink-0">
              <h2 className="text-white font-semibold text-sm">참가자 ({participants.length + 1})</h2>

              <button onClick={() => setIsParticipantsOpen(false)} className="text-gray-400 hover:text-white">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-2 space-y-2">
              {/* Local video tile (always camera) */}
              <div
                draggable
                onDragStart={(e) => e.dataTransfer.setData('text/plain', 'local')}
                className={`relative bg-gray-800 rounded-lg overflow-hidden ring-2 ${pinnedParticipant === 'local' ? 'ring-yellow-400' : 'ring-blue-500'} transition-all cursor-grab active:cursor-grabbing`}
                style={{ aspectRatio: '1/1', width: '100%' }}
              >
                <div className="absolute inset-0">
                  <video
                    ref={(el) => {
                      localVideoTileRef.current = el;
                      if (!el) return;
                      const cameraStream = (isVirtualBackgroundEnabled && virtualBgStreamRef.current)
                        ? virtualBgStreamRef.current
                        : localStreamRef.current;
                      if (cameraStream && el.srcObject !== cameraStream) el.srcObject = cameraStream;
                    }}
                    autoPlay
                    playsInline
                    muted
                    className="w-full h-full object-cover mirror-video"
                  />
                  {isVideoMuted && (
                    <div className="absolute inset-0 bg-gray-800 flex items-center justify-center">
                      <div className="w-10 h-10 rounded-full bg-blue-600 flex items-center justify-center"><span className="text-sm font-bold text-white">{userName?.charAt(0)?.toUpperCase()}</span></div>
                    </div>
                  )}
                  <div className="absolute bottom-1 left-1">
                    <span className="bg-black/60 text-white text-[10px] px-1.5 py-0.5 rounded">{userName} (나)</span>
                  </div>
                </div>
              </div>
              {/* Remote participant tiles (face/avatar) */}
              {participants.map((p) => (
                <div
                  key={p.socketId}
                  draggable
                  onDragStart={(e) => e.dataTransfer.setData('text/plain', p.socketId)}
                  className={`relative bg-gray-800 rounded-lg overflow-hidden ring-2 ${pinnedParticipant === p.socketId ? 'ring-yellow-400' : 'ring-transparent'} transition-all cursor-grab active:cursor-grabbing`}
                  style={{ aspectRatio: '1/1', width: '100%' }}
                >
                  <div className="absolute inset-0">
                    {/* Tile always shows camera (p.stream), not screen share */}
                    {p.stream ? (
                      <VideoPlayer stream={p.stream} muted={false} mirror={!p.isScreenSharing} />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center"><div className="w-10 h-10 rounded-full bg-purple-600 flex items-center justify-center"><span className="text-sm font-bold text-white">{p.userName?.charAt(0)?.toUpperCase()}</span></div></div>
                    )}
                    <div className="absolute bottom-1 left-1 flex items-center gap-1">
                      <span className="bg-black/60 text-white text-[10px] px-1.5 py-0.5 rounded truncate max-w-[80px]">{p.userName}</span>
                      {p.isScreenSharing && <span className="bg-green-600/80 text-white text-[9px] px-1 py-0.5 rounded">공유</span>}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* ▸ CENTER: Video layout (full) */}
        <div className="flex-1 p-2 flex flex-col overflow-hidden">
          {/* ── Main video (full height) ── */}
          {(() => {
            const screenSharer = participants.find(p => p.isScreenSharing);
            const anyScreenSharing = isScreenSharing || !!screenSharer;
            const activePresentation = isPresenting
              ? { files: presentationFiles, currentIndex: presentationIndex, zoom: presentationZoom, presenterName: userName + ' (나)', isLocal: true }
              : remotePresentation
                ? { files: remotePresentation.files, currentIndex: remotePresentation.currentIndex, zoom: remotePresentation.zoom, presenterName: remotePresentation.presenterName, isLocal: false }
                : null;

            // Pinned participant video for main screen
            const pinnedP = pinnedParticipant && pinnedParticipant !== 'local'
              ? participants.find(p => p.socketId === pinnedParticipant)
              : null;

            return (
              <div
                ref={mainVideoAreaRef}
                className="flex-1 min-h-0 relative"
                onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; }}
                onDrop={(e) => {
                  e.preventDefault();
                  const id = e.dataTransfer.getData('text/plain');
                  const source = e.dataTransfer.getData('text/source');
                  if (!id || !mainVideoAreaRef.current) return;
                  const rect = mainVideoAreaRef.current.getBoundingClientRect();
                  const tileSize = 13 * 16; // 13rem in px
                  let px, py;
                  if (source === 'pinned') {
                    px = e.clientX - rect.left - pinnedDragOffset.current.x;
                    py = e.clientY - rect.top - pinnedDragOffset.current.y;
                  } else {
                    px = e.clientX - rect.left - tileSize / 2;
                    py = e.clientY - rect.top - tileSize / 2;
                  }
                  px = Math.max(0, Math.min(px, rect.width - tileSize));
                  py = Math.max(0, Math.min(py, rect.height - tileSize));
                  // Store as percentage for cross-screen sync
                  const pctPos = { xPct: (px / rect.width) * 100, yPct: (py / rect.height) * 100 };
                  setPinnedPosition(pctPos);
                  setPinnedParticipant(id);
                  // Broadcast: convert 'local' to real socketId so others see the right person
                  const broadcastId = id === 'local' ? socketRef.current?.id : id;
                  if (socketRef.current) socketRef.current.emit('pin-participant', { roomId, pinnedId: broadcastId, position: pctPos });
                }}
              >
                {/* Pinned participant overlay — freely positioned */}
                {(() => {
                  if (!pinnedParticipant) return null;
                  // Resolve pinned participant: 'local' = my camera, otherwise find in participants list
                  const isLocal = pinnedParticipant === 'local';
                  const pinnedRemote = !isLocal ? participants.find(p => p.socketId === pinnedParticipant) : null;
                  // If remote pinned participant left the room, clear pin
                  if (!isLocal && !pinnedRemote) return null;
                  const pinnedStream = isLocal
                    ? (virtualBgStreamRef.current || localStreamRef.current)
                    : pinnedRemote?.stream;
                  const pinnedName = isLocal ? `${userName} (나)` : (pinnedRemote?.userName || '');
                  const pinnedInitial = isLocal ? userName?.charAt(0)?.toUpperCase() : pinnedRemote?.userName?.charAt(0)?.toUpperCase();
                  const bgColor = isLocal ? 'bg-blue-600' : 'bg-purple-600';

                  return (
                    <div
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData('text/plain', pinnedParticipant);
                        e.dataTransfer.setData('text/source', 'pinned');
                        const rect = e.currentTarget.getBoundingClientRect();
                        pinnedDragOffset.current = { x: e.clientX - rect.left, y: e.clientY - rect.top };
                      }}
                      className="absolute z-20 flex flex-col items-center cursor-grab active:cursor-grabbing"
                      style={{ width: '13rem', left: `${pinnedPosition.xPct ?? 0}%`, top: `${pinnedPosition.yPct ?? 0}%` }}
                    >
                      <div className="relative w-full aspect-square bg-gray-800 rounded-full overflow-hidden shadow-lg ring-2 ring-yellow-400">
                        {pinnedStream ? (
                          <>
                            <VideoPlayer stream={pinnedStream} muted={isLocal} mirror={isLocal} />
                            {isLocal && isVideoMuted && (
                              <div className="absolute inset-0 bg-gray-800 flex items-center justify-center">
                                <div className={`w-10 h-10 rounded-full ${bgColor} flex items-center justify-center`}><span className="text-sm font-bold text-white">{pinnedInitial}</span></div>
                              </div>
                            )}
                          </>
                        ) : (
                          <div className="w-full h-full flex items-center justify-center">
                            <div className={`w-10 h-10 rounded-full ${bgColor} flex items-center justify-center`}><span className="text-sm font-bold text-white">{pinnedInitial}</span></div>
                          </div>
                        )}
                      </div>
                      <span className="mt-1 bg-black/60 text-white text-[10px] px-1.5 py-0.5 rounded">{pinnedName}</span>
                      <button
                        onClick={() => { setPinnedParticipant(null); if (socketRef.current) socketRef.current.emit('unpin-participant', { roomId }); }}
                        className="absolute top-1 right-1 bg-black/60 hover:bg-black/80 text-white p-1 rounded-full transition"
                        title="고정 해제"
                      >
                        <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
                      </button>
                    </div>
                  );
                })()}
                {activePresentation ? (
                  /* File presentation active */
                  <div
                    ref={!activePresentation.isLocal ? mirrorOuterRef : undefined}
                    className="relative bg-gray-900 rounded-lg overflow-hidden w-full h-full"
                  >
                    {/* ── Presentation content (shared renderer) ── */}
                    {(() => {
                      const currentFile = activePresentation.files[activePresentation.currentIndex];
                      if (!currentFile) return null;
                      const ext = (currentFile.name || '').split('.').pop().toLowerCase();
                      const isImage = ['png','jpg','jpeg','gif','webp','svg','bmp'].includes(ext);
                      const isIframe = ['pdf','html','htm'].includes(ext);
                      const isText = ['txt','md','csv'].includes(ext);
                      const isOffice = ['doc','docx','xls','xlsx','ppt','pptx'].includes(ext);

                      // Cursor overlay for non-presenter
                      const cursorOverlay = !activePresentation.isLocal && remoteCursor && (
                        <div className="absolute inset-0 pointer-events-none" style={{ zIndex: 20 }}>
                          {remoteCursor.dragging && remoteCursor.dragStart && (
                            <div
                              className="absolute"
                              style={{
                                left: `${Math.min(remoteCursor.dragStart.x, remoteCursor.x)}%`,
                                top: `${Math.min(remoteCursor.dragStart.y, remoteCursor.y)}%`,
                                width: `${Math.abs(remoteCursor.x - remoteCursor.dragStart.x)}%`,
                                height: `${Math.abs(remoteCursor.y - remoteCursor.dragStart.y)}%`,
                                backgroundColor: 'rgba(59, 130, 246, 0.25)',
                                border: '1.5px solid rgba(59, 130, 246, 0.6)',
                                borderRadius: '2px'
                              }}
                            />
                          )}
                          <div
                            className="absolute"
                            style={{
                              left: `${remoteCursor.x}%`,
                              top: `${remoteCursor.y}%`,
                              transform: 'translate(-50%, -50%)'
                            }}
                          >
                            <div className={`rounded-full ${remoteCursor.dragging ? 'w-6 h-6 bg-blue-500/50' : 'w-8 h-8 bg-orange-500/50'}`} />
                          </div>
                        </div>
                      );

                      // Rendered content element
                      let contentElement = null;
                      if (isImage) {
                        contentElement = (
                          <div
                            ref={presentationContentRef}
                            className="relative"
                            style={{ display: 'inline-flex', maxWidth: '100%', maxHeight: '100%', transform: `scale(${activePresentation.zoom})`, transformOrigin: 'center', transition: 'transform 0.2s' }}
                          >
                            <img
                              src={currentFile.url}
                              alt={currentFile.name}
                              className="block max-w-full max-h-full object-contain select-none"
                              draggable={false}
                            />
                            {cursorOverlay}
                          </div>
                        );
                      } else if (isIframe) {
                        contentElement = (
                          <div ref={presentationContentRef} className="relative w-full h-full">
                            <iframe
                              key={`iframe-${currentFile.url}-${activePresentation.isLocal}`}
                              ref={presentationIframeRef}
                              onLoad={handleIframeLoad}
                              src={currentFile.url}
                              title={currentFile.name}
                              className="w-full h-full border-0"
                              sandbox="allow-same-origin allow-scripts"
                              style={{
                                transform: `scale(${activePresentation.zoom})`, transformOrigin: 'top left',
                                width: `${100 / activePresentation.zoom}%`, height: `${100 / activePresentation.zoom}%`,
                                transition: 'transform 0.2s'
                              }}
                            />
                            {!activePresentation.isLocal && (
                              <div className="absolute inset-0" style={{ zIndex: 10 }} onWheel={(e) => e.preventDefault()} />
                            )}
                            {cursorOverlay}
                          </div>
                        );
                      } else if (isText) {
                        contentElement = (
                          <div ref={presentationContentRef} className="relative w-full h-full">
                            <iframe
                              key={`iframe-${currentFile.url}-${activePresentation.isLocal}`}
                              ref={presentationIframeRef}
                              onLoad={handleIframeLoad}
                              src={currentFile.url}
                              title={currentFile.name}
                              className="w-full h-full border-0 bg-white"
                              style={{
                                transform: `scale(${activePresentation.zoom})`, transformOrigin: 'top left',
                                width: `${100 / activePresentation.zoom}%`, height: `${100 / activePresentation.zoom}%`,
                                transition: 'transform 0.2s'
                              }}
                            />
                            {!activePresentation.isLocal && (
                              <div className="absolute inset-0" style={{ zIndex: 10 }} />
                            )}
                            {cursorOverlay}
                          </div>
                        );
                      } else if (isOffice) {
                        contentElement = (
                          <div className="flex flex-col items-center justify-center gap-4 text-white">
                            <svg className="w-16 h-16 text-blue-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" /></svg>
                            <p className="text-lg font-medium">{currentFile.name}</p>
                            <p className="text-sm text-gray-400">Office 문서는 미리보기를 지원하지 않습니다</p>
                            <a href={currentFile.url} download={currentFile.name} className="px-4 py-2 bg-blue-600 hover:bg-blue-500 rounded-lg text-sm transition">다운로드</a>
                          </div>
                        );
                      } else {
                        contentElement = (
                          <div className="flex flex-col items-center justify-center gap-4 text-white">
                            <svg className="w-16 h-16 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" /></svg>
                            <p className="text-lg font-medium">{currentFile.name}</p>
                            <a href={currentFile.url} download={currentFile.name} className="px-4 py-2 bg-blue-600 hover:bg-blue-500 rounded-lg text-sm transition">다운로드</a>
                          </div>
                        );
                      }

                      // ── Presenter: normal container ──
                      if (activePresentation.isLocal) {
                        return (
                          <div
                            ref={presentationContainerRef}
                            onScroll={handlePresentationScroll}
                            className="w-full h-full flex items-center justify-center overflow-auto"
                            style={{ cursor: activePresentation.zoom > 1 ? 'grab' : 'default' }}
                          >
                            {contentElement}
                          </div>
                        );
                      }

                      // ── Non-presenter: mirror viewport (renders at presenter's exact dimensions, CSS-scaled to fit) ──
                      const pw = remotePresentation?.viewportWidth;
                      const ph = remotePresentation?.viewportHeight;
                      if (pw > 0 && ph > 0) {
                        const cw = mirrorContainerSize.w || 1;
                        const ch = mirrorContainerSize.h || 1;
                        const fitScale = Math.min(cw / pw, ch / ph);
                        return (
                          <div className="absolute inset-0 flex items-center justify-center overflow-hidden">
                            <div
                              ref={presentationContainerRef}
                              className="flex items-center justify-center overflow-hidden"
                              style={{ width: pw, height: ph, transform: `scale(${fitScale})`, transformOrigin: 'center', flexShrink: 0 }}
                            >
                              {contentElement}
                            </div>
                          </div>
                        );
                      }

                      // ── Non-presenter fallback (no viewport data yet) ──
                      return (
                        <div
                          ref={presentationContainerRef}
                          className="w-full h-full flex items-center justify-center overflow-hidden"
                        >
                          {contentElement}
                        </div>
                      );
                    })()}


                    {/* Top bar: file name + presenter */}
                    <div className="absolute top-3 left-3 right-3 flex items-center justify-between pointer-events-none">
                      <span className="bg-orange-600/80 text-white text-sm px-2.5 py-1 rounded pointer-events-auto">
                        프레젠테이션 — {activePresentation.presenterName}
                      </span>
                      <span className="bg-black/60 text-white text-xs px-2 py-1 rounded">
                        {activePresentation.files[activePresentation.currentIndex]?.name}
                      </span>
                    </div>

                    {/* Bottom controls — presenter only */}
                    {activePresentation.isLocal && (
                    <div className="absolute bottom-3 left-1/2 -translate-x-1/2 flex items-center gap-2">
                      {/* Page navigation */}
                      {activePresentation.files.length > 1 && (
                        <div className="flex items-center gap-1 bg-black/70 rounded-lg px-2 py-1.5">
                          <button
                            onClick={() => updatePresentationIndex(Math.max(0, activePresentation.currentIndex - 1))}
                            disabled={activePresentation.currentIndex === 0}
                            className="text-white disabled:text-gray-500 hover:text-blue-400 transition p-0.5"
                            title="이전 (←)"
                          >
                            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" /></svg>
                          </button>
                          <span className="text-white text-sm min-w-[60px] text-center">
                            {activePresentation.currentIndex + 1} / {activePresentation.files.length}
                          </span>
                          <button
                            onClick={() => updatePresentationIndex(Math.min(activePresentation.files.length - 1, activePresentation.currentIndex + 1))}
                            disabled={activePresentation.currentIndex === activePresentation.files.length - 1}
                            className="text-white disabled:text-gray-500 hover:text-blue-400 transition p-0.5"
                            title="다음 (→)"
                          >
                            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" /></svg>
                          </button>
                        </div>
                      )}

                      {/* Zoom controls */}
                      <div className="flex items-center gap-1 bg-black/70 rounded-lg px-2 py-1.5">
                        <button
                          onClick={() => updatePresentationZoom(activePresentation.zoom - 0.25)}
                          disabled={activePresentation.zoom <= 0.5}
                          className="text-white disabled:text-gray-500 hover:text-blue-400 transition p-0.5"
                          title="축소 (Ctrl+-)"
                        >
                          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0zM13 10H7" /></svg>
                        </button>
                        <span className="text-white text-xs min-w-[40px] text-center">{Math.round(activePresentation.zoom * 100)}%</span>
                        <button
                          onClick={() => updatePresentationZoom(activePresentation.zoom + 0.25)}
                          disabled={activePresentation.zoom >= 3}
                          className="text-white disabled:text-gray-500 hover:text-blue-400 transition p-0.5"
                          title="확대 (Ctrl++)"
                        >
                          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0zM10 7v3m0 0v3m0-3h3m-3 0H7" /></svg>
                        </button>
                        <button
                          onClick={() => updatePresentationZoom(1)}
                          className="text-white hover:text-blue-400 transition p-0.5 ml-1"
                          title="원본 크기"
                        >
                          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 8V4m0 0h4M4 4l5 5m11-1V4m0 0h-4m4 0l-5 5M4 16v4m0 0h4m-4 0l5-5m11 5l-5-5m5 5v-4m0 4h-4" /></svg>
                        </button>
                      </div>

                      {/* Stop button */}
                      <button
                        onClick={stopPresentation}
                        className="bg-red-600/80 hover:bg-red-600 text-white text-sm px-3 py-1.5 rounded-lg transition"
                        title="프레젠테이션 종료 (Esc)"
                      >
                        종료
                      </button>
                    </div>
                    )}
                    {/* Page indicator for non-presenters */}
                    {!activePresentation.isLocal && activePresentation.files.length > 1 && (
                    <div className="absolute bottom-3 left-1/2 -translate-x-1/2">
                      <span className="bg-black/60 text-white text-sm px-3 py-1.5 rounded-lg">
                        {activePresentation.currentIndex + 1} / {activePresentation.files.length}
                      </span>
                    </div>
                    )}
                  </div>
                ) : anyScreenSharing ? (
                  /* Screen share active → show shared screen in main */
                  <div className="relative bg-gray-900 rounded-lg overflow-hidden w-full h-full">
                    {isScreenSharing ? (
                      /* Local is sharing → localVideoRef has screen stream */
                      <>
                        <video ref={(el) => { localVideoRef.current = el; if (el && !el.srcObject && screenStreamRef.current) el.srcObject = screenStreamRef.current; }} autoPlay playsInline muted className="w-full h-full object-contain" />
                        <div className="absolute bottom-3 left-3 flex items-center gap-1.5">
                          <span className="bg-green-600/80 text-white text-sm px-2.5 py-1 rounded">화면 공유중 — {userName} (나)</span>
                        </div>
                      </>
                    ) : screenSharer?.screenStream ? (
                      /* Remote is sharing → show their dedicated screen stream */
                      <>
                        <VideoPlayer stream={screenSharer.screenStream} muted={false} mirror={false} />
                        <div className="absolute bottom-3 left-3 flex items-center gap-1.5">
                          <span className="bg-green-600/80 text-white text-sm px-2.5 py-1 rounded">화면 공유중 — {screenSharer.userName}</span>
                        </div>
                      </>
                    ) : null}
                  </div>
                ) : (
                  /* No screen share → show local camera in main */
                  <div className="relative bg-gray-800 rounded-lg overflow-hidden w-full h-full">
                    <video ref={(el) => { localVideoRef.current = el; if (el && !el.srcObject) { if (virtualBgStreamRef.current) el.srcObject = virtualBgStreamRef.current; else if (localStreamRef.current) el.srcObject = localStreamRef.current; } }} autoPlay playsInline muted className="w-full h-full object-cover mirror-video" />
                    {isVideoMuted && (
                      <div className="absolute inset-0 bg-gray-800 flex items-center justify-center">
                        <div className="w-20 h-20 rounded-full bg-blue-600 flex items-center justify-center"><span className="text-2xl font-bold text-white">{userName?.charAt(0)?.toUpperCase()}</span></div>
                      </div>
                    )}
                    <div className="absolute bottom-3 left-3 flex items-center gap-1.5">
                      <span className="bg-black/60 text-white text-sm px-2.5 py-1 rounded">{userName} (나)</span>
                      {isAudioMuted && <span className="bg-red-600/80 p-1 rounded"><svg className="w-3.5 h-3.5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z" /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2" /></svg></span>}
                    </div>
                  </div>
                )}
              </div>
            );
          })()}

        </div>

        {/* ▸ RIGHT: Transcript sidebar (전사 패널, chat 다음 순서) */}
        {isTranscriptOpen && (
          <div
            className={`${mobile ? 'fixed inset-0 z-50' : 'w-80 shrink-0 order-2'} bg-gray-800 flex flex-col border-l border-gray-700`}
            onTouchStart={handleTouchStart} onTouchMove={handleTouchMove} onTouchEnd={() => handleTouchEnd(() => setIsTranscriptOpen(false))}
          >
            <div className="flex items-center justify-between p-3 border-b border-gray-700 shrink-0">
              <div className="flex items-center gap-2">
                <h2 className="text-white font-semibold text-sm">실시간 전사</h2>
                {isLiveTranscribing && <span className="w-2 h-2 rounded-full bg-green-400 animate-pulse-recording" />}
              </div>
              <div className="flex items-center gap-2">
                <button onClick={() => setLiveTranscript([])} title="전사 내용 지우기" className="text-gray-400 hover:text-white text-xs">지우기</button>
                <button onClick={() => setIsTranscriptOpen(false)} className="text-gray-400 hover:text-white">
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
                </button>
              </div>
            </div>

            {/* Transcript entries */}
            <div className="flex-1 overflow-y-auto p-3 space-y-2">
              {liveTranscript.length === 0 && !interimTranscript && (
                <div className="text-center text-gray-500 text-sm mt-8">
                  <svg className="w-12 h-12 mx-auto mb-3 text-gray-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" /></svg>
                  <p>전사 버튼을 눌러</p>
                  <p>음성 인식을 시작하세요</p>
                </div>
              )}
              {liveTranscript.map((t, i) => (
                <div key={i} className="bg-gray-700/50 rounded-lg p-2.5">
                  <div className="flex items-center gap-2 mb-1">
                    <span className="text-xs font-semibold text-yellow-300">{t.userName}</span>
                    <span className="text-[10px] text-gray-400">{new Date(t.timestamp).toLocaleTimeString('ko-KR')}</span>
                  </div>
                  <p className="text-sm text-white leading-relaxed">{t.text}</p>
                </div>
              ))}
              {/* Interim text (typing indicator) */}
              {interimTranscript && (
                <div className="bg-yellow-900/30 border border-yellow-700/40 rounded-lg p-2.5 animate-pulse-recording">
                  <div className="flex items-center gap-2 mb-1">
                    <span className="text-xs font-semibold text-yellow-300">{userName}</span>
                    <span className="text-[10px] text-yellow-500">인식중...</span>
                  </div>
                  <p className="text-sm text-yellow-200/80 italic">{interimTranscript}</p>
                </div>
              )}
              <div ref={transcriptEndRef} />
            </div>

            {/* Status bar */}
            <div className="p-3 border-t border-gray-700 shrink-0">
              {!isLiveTranscribing ? (
                <button onClick={toggleLiveTranscription} className="w-full py-2 bg-yellow-600 text-white rounded-lg text-sm font-medium hover:bg-yellow-500 transition">
                  전사 시작
                </button>
              ) : (
                <button onClick={toggleLiveTranscription} className="w-full py-2 bg-gray-600 text-white rounded-lg text-sm font-medium hover:bg-gray-500 transition">
                  전사 중지
                </button>
              )}
            </div>
          </div>
        )}

        {/* ▸ RIGHT: Chat sidebar (채팅 패널, transcript 이전 순서) */}
        {isChatOpen && (
          <div
            className={`${mobile ? 'fixed inset-0 z-50' : 'w-80 shrink-0 order-1'} bg-gray-800 flex flex-col border-l border-gray-700`}
            onTouchStart={handleTouchStart} onTouchMove={handleTouchMove} onTouchEnd={() => handleTouchEnd(() => setIsChatOpen(false))}
          >
            <div className="flex items-center justify-between p-3 border-b border-gray-700 shrink-0">
              <h2 className="text-white font-semibold text-sm">채팅</h2>
              <div className="flex items-center gap-2">
                <button onClick={exportChatHistory} title="JSON" className="text-gray-400 hover:text-white text-xs">JSON</button>
                <button onClick={exportChatHistoryCsv} title="CSV" className="text-gray-400 hover:text-white text-xs">CSV</button>
                <button onClick={generateMinutes} title="회의록" className="text-gray-400 hover:text-white text-xs">회의록</button>
                <button onClick={() => setIsChatOpen(false)} className="text-gray-400 hover:text-white">
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" /></svg>
                </button>
              </div>
            </div>
            <div className="px-3 py-2 border-b border-gray-700 shrink-0">
              <input type="text" value={chatSearch} onChange={(e) => setChatSearch(e.target.value)} placeholder="검색..." className="w-full px-3 py-1.5 bg-gray-700 rounded text-white text-sm placeholder-gray-400 focus:outline-none" />
            </div>
            <div className="flex-1 overflow-y-auto p-3 space-y-3">
              {filteredMessages.map((m) => (
                <div key={m.id} className={`${m.userId === userId ? 'ml-8' : 'mr-8'}`}>
                  <div className={`rounded-lg p-3 ${m.userId === userId ? 'bg-blue-600/30' : 'bg-gray-700'}`}>
                    <div className="flex items-center gap-2 mb-1">
                      <span className="text-xs font-semibold text-blue-300">{m.userName}</span>
                      <span className="text-[10px] text-gray-400">{new Date(m.timestamp).toLocaleTimeString('ko-KR')}</span>
                    </div>
                    {m.type === 'text' && <p className="text-sm text-white break-words">{m.message}</p>}
                    {m.type === 'voice' && (
                      <div>
                        <div className="flex items-center gap-2">
                          {m.audioUrl ? (
                            <button onClick={() => playAudio(m.audioUrl, m.id)} className="flex items-center gap-1 bg-purple-600/50 hover:bg-purple-600/70 rounded-full px-3 py-1 text-xs text-white">
                              {playingAudioId === m.id ? '⏸' : '▶'} {m.duration || 0}초
                            </button>
                          ) : <span className="text-xs text-gray-400">음성 ({m.duration || 0}초)</span>}
                        </div>
                        {m.transcript && <p className="text-xs text-gray-300 mt-1 italic">{m.transcript}</p>}
                      </div>
                    )}
                  </div>
                </div>
              ))}
              <div ref={chatEndRef} />
            </div>
            {/* Recording live text preview */}
            {isRecording && recordingLiveText && (
              <div className="px-3 py-2 border-t border-gray-700 bg-red-900/20 shrink-0">
                <p className="text-xs text-red-300 mb-1">녹음 중 인식 텍스트:</p>
                <p className="text-sm text-white italic">{recordingLiveText}</p>
              </div>
            )}
            <div className="p-3 border-t border-gray-700 shrink-0">
              <div className="flex items-center gap-2">
                <button
                  onClick={isRecording ? stopVoiceRecording : startVoiceRecording}
                  disabled={isRecordingStarting || !hasMicrophone}
                  className={`p-2 rounded-lg transition ${isRecording ? 'bg-red-600 animate-pulse-recording' : 'bg-gray-700 hover:bg-gray-600'} ${(isRecordingStarting || !hasMicrophone) ? 'opacity-60 cursor-not-allowed' : ''}`}
                  title={isRecording ? '녹음 중지 (Ctrl+M)' : (isRecordingStarting ? '녹음 시작 중...' : (!hasMicrophone ? '마이크 장치 없음' : '음성 메시지 (Ctrl+M)'))}
                >
                  <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z" /></svg>
                </button>
                {!hasMicrophone && <span className="text-orange-400 text-xs">마이크 없음</span>}
                {isRecordingStarting && <span className="text-yellow-400 text-xs">시작중...</span>}
                {isRecording && <span className="text-red-400 text-xs">{recordingTime}초</span>}
                <input
                  type="text"
                  value={newMessage}
                  onChange={(e) => setNewMessage(e.target.value)}
                  onCompositionStart={() => { chatInputComposingRef.current = true; }}
                  onCompositionEnd={() => { chatInputComposingRef.current = false; }}
                  onKeyDown={handleChatInputKeyDown}
                  placeholder="메시지 입력..."
                  className="flex-1 px-3 py-2 bg-gray-700 rounded-lg text-white text-sm placeholder-gray-400 focus:outline-none focus:ring-1 focus:ring-blue-500"
                />
                <button onClick={sendMessage} disabled={!newMessage.trim()} className="p-2 bg-blue-600 rounded-lg hover:bg-blue-500 disabled:opacity-50 transition">
                  <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8" /></svg>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* ── Controls bar ── */}
      <div className="shrink-0 bg-gray-800/95 border-t border-gray-700 px-4 py-3">
        {isControlsCollapsed ? (
          <div className="flex justify-center">
            <button onClick={() => setIsControlsCollapsed(false)} className="text-gray-400 hover:text-white">
              <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 15l7-7 7 7" /></svg>
            </button>
          </div>
        ) : (
          <div className="flex items-center justify-center gap-2 md:gap-3 flex-wrap">
            {/* Participants (LEFT) */}
            <button onClick={() => setIsParticipantsOpen((v) => !v)} className={`p-3 rounded-full transition ${isParticipantsOpen ? 'bg-blue-600 hover:bg-blue-500' : 'bg-gray-700 hover:bg-gray-600'}`} title="참가자 (좌측)">
              <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z" /></svg>
            </button>

            {/* Mute */}
            <button onClick={toggleAudio} className={`p-3 rounded-full transition ${isAudioMuted ? 'bg-red-600 hover:bg-red-500' : 'bg-gray-700 hover:bg-gray-600'}`} title="음소거 (Space)">
              <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                {isAudioMuted ? (<><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z" /><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2" /></>) : (
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z" />
                )}
              </svg>
            </button>

            {/* Video */}
            <button onClick={toggleVideo} className={`p-3 rounded-full transition ${isVideoMuted ? 'bg-red-600 hover:bg-red-500' : 'bg-gray-700 hover:bg-gray-600'}`} title="카메라 (Ctrl+D)">
              <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                {isVideoMuted ? <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636" /> :
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" />}
              </svg>
            </button>

            {/* Screen share */}
            <button onClick={toggleScreenShare} className={`p-3 rounded-full transition ${isScreenSharing ? 'bg-green-600 hover:bg-green-500' : 'bg-gray-700 hover:bg-gray-600'}`} title="화면 공유 (Ctrl+E)">
              <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" /></svg>
            </button>

            {/* File presentation */}
            <div className="relative">
              <button
                onClick={() => { if (isPresenting) stopPresentation(); else fileInputRef.current?.click(); }}
                className={`p-3 rounded-full transition ${isPresenting ? 'bg-orange-600 hover:bg-orange-500' : (remotePresentation ? 'bg-orange-600/50' : 'bg-gray-700 hover:bg-gray-600')}`}
                title={isPresenting ? '프레젠테이션 종료' : '파일 프레젠테이션'}
                disabled={!!remotePresentation && !isPresenting}
              >
                <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z" /></svg>
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*,.pdf,.html,.htm,.txt,.md,.csv,.doc,.docx,.xls,.xlsx,.ppt,.pptx"
                multiple
                onChange={handlePresentationFileSelect}
                className="hidden"
              />
            </div>

            {/* Virtual background */}
            <div className="relative">
              <button onClick={() => { if (isVirtualBackgroundEnabled) stopVirtualBackground(); else setShowVBMenu((v) => !v); }} className={`p-3 rounded-full transition ${isVirtualBackgroundEnabled ? 'bg-purple-600 hover:bg-purple-500' : 'bg-gray-700 hover:bg-gray-600'}`} title="가상 배경">
                <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" /></svg>
              </button>
              {showVBMenu && !isVirtualBackgroundEnabled && (
                <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 bg-gray-700 rounded-lg p-3 shadow-xl w-56 z-10">
                  <p className="text-xs text-gray-300 mb-2">배경 선택</p>
                  <div className="grid grid-cols-2 gap-2">
                    {VIRTUAL_BG_PRESETS.map((p) => (<button key={p.id} onClick={() => handleVBPreset(p)} className="text-xs bg-gray-600 hover:bg-gray-500 rounded p-2 text-white">{p.label}</button>))}
                    {customBackgrounds.map((p) => (<button key={p.id} onClick={() => handleVBPreset(p)} className="text-xs bg-gray-600 hover:bg-gray-500 rounded p-2 text-white truncate">{p.label}</button>))}
                  </div>
                  <label className="block mt-2 text-xs text-center text-blue-400 cursor-pointer hover:text-blue-300">이미지 업로드<input type="file" accept="image/*" onChange={handleCustomBGUpload} className="hidden" /></label>
                </div>
              )}
            </div>

            {/* Camera switch (mobile) */}
            {mobile && (
              <button onClick={switchCamera} className="p-3 rounded-full bg-gray-700 hover:bg-gray-600 transition" title="카메라 전환">
                <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" /></svg>
              </button>
            )}

            {/* Chat */}
            <button onClick={() => { setIsChatOpen(true); if (mobile) setIsTranscriptOpen(false); }} className={`p-3 rounded-full transition ${isChatOpen ? 'bg-blue-600 hover:bg-blue-500' : 'bg-gray-700 hover:bg-gray-600'}`} title="채팅">
              <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" /></svg>
            </button>

            {/* Transcript (RIGHT) */}
            <button onClick={() => { setIsTranscriptOpen(true); if (mobile) setIsChatOpen(false); }} className={`p-3 rounded-full transition ${isTranscriptOpen ? 'bg-yellow-600 hover:bg-yellow-500' : 'bg-gray-700 hover:bg-gray-600'}`} title="전사 패널 (우측, Ctrl+B)">
              <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" /></svg>
            </button>

            {/* Collapse (mobile) */}
            <button onClick={() => setIsControlsCollapsed(true)} className="p-3 rounded-full bg-gray-700 hover:bg-gray-600 transition md:hidden">
              <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" /></svg>
            </button>
          </div>
        )}
      </div>

      <canvas ref={canvasRef} className="hidden" />
    </div>
  );
}

// ─── VideoPlayer component ───
// Memoized so unrelated parent re-renders (chat messages, cursor moves, ticks,
// status map updates) don't trigger reconciliation on every remote tile.
const VideoPlayer = memo(function VideoPlayer({ stream, muted, mirror }) {
  const videoRef = useRef(null);
  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    if (el.srcObject !== stream) el.srcObject = stream || null;
  }, [stream]);
  return (
    <video
      ref={videoRef}
      autoPlay
      playsInline
      muted={muted}
      className={`w-full h-full object-cover ${mirror ? 'mirror-video' : ''}`}
    />
  );
}, (prev, next) =>
  prev.stream === next.stream &&
  prev.muted === next.muted &&
  prev.mirror === next.mirror
);
