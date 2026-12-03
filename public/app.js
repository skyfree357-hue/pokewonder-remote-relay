'use strict';

(() => {
  const P = globalThis.PWHDRemoteProtocol;
  const I = globalThis.PWHDMobileIdentity;
  const publicId = decodeURIComponent(location.pathname.split('/').filter(Boolean).pop() || '');
  const status = document.querySelector('#status');
  const notice = document.querySelector('#notice');
  const video = document.querySelector('#game-video');
  const videoShell = document.querySelector('#video-shell');
  const latency = document.querySelector('#latency');
  const textPanel = document.querySelector('#text-panel');
  const zoomButton = document.querySelector('#zoom-view');
  const panButton = document.querySelector('#pan-view');
  const mouseButton = document.querySelector('#mouse-view');
  let socket = null;
  let keys = null;
  let binding = null;
  let peer = null;
  let channel = null;
  let session = null;
  let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  let commandSeq = 0;
  let pendingCandidates = [];
  let heldCodes = new Set();
  let pingTimer = null;
  let reconnectTimer = null;
  let pairRetryTimer = null;
  let pendingPairRequest = null;
  let pairSecret = '';
  let pairExpiresAt = 0;
  let pairingMode = false;
  let hiddenAt = 0;
  let wakeTimer = null;
  let lastRecoveryAt = 0;
  let peerRecoveryTimer = null;
  let videoPlaybackTimer = null;
  let videoPlaybackRetries = 0;
  let installPrompt = null;
  let videoGesture = null;
  let viewScale = matchMedia('(orientation: portrait)').matches ? 2 : 1;
  let panX = 0;
  let panY = 0;
  let panMode = false;
  let panGesture = null;
  let mouseMode = false;
  let mouseGesture = null;
  let encounterAudioContext = null;
  let encounterAlertSource = null;
  let encounterAlertGain = null;
  let encounterAlertKind = '';
  let encounterAlertVolume = 0;

  function encounterAlertBuffer(context, kind) {
    const shinyNotes = [[880, 0, 0.1], [1175, 0.11, 0.1], [1568, 0.22, 0.2]];
    const legendNotes = [[392, 0, 0.17], [523, 0.2, 0.17], [784, 0.4, 0.2], [1047, 0.63, 0.34]];
    const notes = kind === 'shiny' ? shinyNotes : kind === 'both'
      ? [...legendNotes, ...shinyNotes.map(([frequency, offset, duration]) => [frequency, offset + 1.02, duration])]
      : legendNotes;
    const duration = kind === 'shiny' ? 0.46 : kind === 'both' ? 1.5 : 1.02;
    const length = Math.max(1, Math.ceil(context.sampleRate * duration));
    const buffer = context.createBuffer(1, length, context.sampleRate);
    const data = buffer.getChannelData(0);
    for (const [frequency, offset, noteDuration] of notes) {
      const start = Math.max(0, Math.floor(offset * context.sampleRate));
      const end = Math.min(length, Math.ceil((offset + noteDuration) * context.sampleRate));
      const fade = Math.max(1, Math.floor(context.sampleRate * 0.012));
      for (let sample = start; sample < end; sample += 1) {
        const local = sample - start;
        const envelope = Math.min(1, local / fade, (end - sample) / fade);
        const time = local / context.sampleRate;
        data[sample] += (Math.sin(2 * Math.PI * frequency * time)
          + Math.sin(2 * Math.PI * frequency * 2 * time) * 0.16) * envelope * 0.68;
      }
    }
    return buffer;
  }

  function stopEncounterAlert() {
    try { encounterAlertSource?.stop(); } catch { /* already stopped */ }
    encounterAlertSource?.disconnect();
    encounterAlertGain?.disconnect();
    encounterAlertSource = null;
    encounterAlertGain = null;
  }

  function syncEncounterAlert() {
    stopEncounterAlert();
    if (!encounterAlertKind || !(encounterAlertVolume > 0) || encounterAudioContext?.state !== 'running') return;
    const source = encounterAudioContext.createBufferSource();
    const gain = encounterAudioContext.createGain();
    source.buffer = encounterAlertBuffer(encounterAudioContext, encounterAlertKind);
    source.loop = true;
    gain.gain.value = encounterAlertVolume * 0.26;
    source.connect(gain).connect(encounterAudioContext.destination);
    source.start();
    encounterAlertSource = source;
    encounterAlertGain = gain;
  }

  function setEncounterAlert(kind, volume) {
    encounterAlertKind = ['shiny', 'legend', 'both'].includes(kind) ? kind : '';
    encounterAlertVolume = Math.min(1, Math.max(0, Number(volume) || 0));
    syncEncounterAlert();
  }

  function setPartyState(packet) {
    const choices = Array.isArray(packet?.choices) ? packet.choices.slice(0, 4) : [];
    document.querySelectorAll('[data-team-index]').forEach(button => {
      const index = Number(button.dataset.teamIndex);
      const pokemon = choices[index];
      const name = String(pokemon?.name || '').trim().slice(0, 24);
      const level = Math.max(0, Math.floor(Number(pokemon?.level) || 0));
      const label = button.querySelector('strong');
      if (!name) {
        label.textContent = `隊伍 ${index + 1}`;
        button.disabled = choices.length > 0;
        button.title = `隊伍第 ${index + 1} 格目前沒有可切換的寶可夢`;
        return;
      }
      label.textContent = name;
      button.disabled = false;
      button.title = `切換成 ${name}${level ? ` Lv${level}` : ''}`;
    });
  }

  function unlockEncounterAudio() {
    const AudioContextClass = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioContextClass) return;
    encounterAudioContext ||= new AudioContextClass();
    const ready = encounterAudioContext.state === 'suspended' ? encounterAudioContext.resume() : Promise.resolve();
    ready.then(syncEncounterAlert).catch(() => {});
  }

  function readPairingIntent() {
    const params = new URLSearchParams(location.hash.slice(1));
    const nextSecret = params.get('pair') || '';
    const nextExpiresAt = Number(params.get('expires')) || 0;
    if (!nextSecret || Date.now() > nextExpiresAt) return false;
    pairSecret = nextSecret;
    pairExpiresAt = nextExpiresAt;
    pairingMode = true;
    pendingPairRequest = null;
    clearTimeout(pairRetryTimer);
    return true;
  }

  function setStatus(state, label) {
    status.dataset.state = state;
    status.querySelector('span').textContent = label;
  }

  function showNotice(message, visible = true) {
    notice.textContent = message;
    notice.hidden = !visible;
  }

  function send(message) {
    if (socket?.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify({ ...message, v: 1, publicId }));
    return true;
  }

  async function prepareIdentity() {
    keys = await I.keyPair();
    binding = await I.getBinding(publicId);
  }

  async function pair() {
    if (!pairingMode || !pairSecret || Date.now() > pairExpiresAt) {
      pairingMode = false;
      clearTimeout(pairRetryTimer);
      showNotice('這支手機尚未配對，或 QR Code 已過期。請回到家中電腦重新產生配對碼。');
      return;
    }
    if (!pendingPairRequest) {
      const deviceId = binding?.deviceId || P.randomToken(18);
      const body = {
        type: 'pair-request', publicId, deviceId,
        label: `${navigator.platform || '手機'} · ${/iPhone|iPad/i.test(navigator.userAgent) ? 'Safari' : 'Chrome'}`.slice(0, 60),
        publicKey: await P.exportPublicKey(keys.publicKey),
        nonce: P.randomToken(24), expiresAt: pairExpiresAt
      };
      pendingPairRequest = { ...body, proof: await P.hmac(pairSecret, body) };
    }
    send(pendingPairRequest);
    setStatus('pairing', '等待電腦確認');
    showNotice('配對申請已送出，請在家中電腦的外掛或遊戲畫面按「允許」。');
    clearTimeout(pairRetryTimer);
    pairRetryTimer = setTimeout(() => pair().catch(error => showNotice(error.message)), 2500);
  }

  async function authenticate() {
    // 從新 QR Code 進入時，配對意圖必須優先於手機中殘留的舊憑證。
    if (pairingMode) {
      await pair();
      return;
    }
    if (!binding) {
      await pair();
      return;
    }
    const body = {
      type: 'auth-hello', publicId, deviceId: binding.deviceId,
      nonce: P.randomToken(24), timestamp: Date.now()
    };
    session = { phoneNonce: body.nonce, authorized: false };
    send({ ...body, signature: await P.sign(keys.privateKey, body) });
    setStatus('connecting', '驗證手機憑證');
  }

  async function handlePairApproved(message) {
    if (!pairingMode || !pairSecret || !message.deviceId) return;
    const body = {
      type: 'pair-approved', publicId, deviceId: message.deviceId,
      desktopPublicKey: message.desktopPublicKey, pairedAt: message.pairedAt
    };
    if (!await P.verifyHmac(pairSecret, message.pairProof, body)) return;
    const desktopKey = await P.importPublicKey(message.desktopPublicKey);
    if (!await P.verify(desktopKey, message.signature, body)) return;
    binding = {
      publicId, deviceId: message.deviceId, desktopPublicKey: message.desktopPublicKey,
      pairedAt: message.pairedAt
    };
    await I.setBinding(publicId, binding);
    pairingMode = false;
    pendingPairRequest = null;
    clearTimeout(pairRetryTimer);
    history.replaceState(null, '', location.pathname);
    showNotice('配對完成，正在建立安全工作階段。');
    await authenticate();
  }

  async function handleAuthChallenge(message) {
    if (!binding || !session || message.deviceId !== binding.deviceId || message.phoneNonce !== session.phoneNonce) return;
    const body = {
      type: 'auth-challenge', publicId, deviceId: binding.deviceId,
      sessionId: message.sessionId, challenge: message.challenge,
      phoneNonce: message.phoneNonce, expiresAt: message.expiresAt
    };
    const desktopKey = await P.importPublicKey(binding.desktopPublicKey);
    if (!await P.verify(desktopKey, message.signature, body) || Date.now() > Number(message.expiresAt)) return;
    session = { ...session, id: message.sessionId, challenge: message.challenge, expiresAt: message.expiresAt };
    const proof = { type: 'auth-proof', publicId, deviceId: binding.deviceId, sessionId: session.id, challenge: session.challenge };
    send({ ...proof, signature: await P.sign(keys.privateKey, proof) });
  }

  async function handleAuthOk(message) {
    if (!binding || !session || message.sessionId !== session.id) return;
    const body = { type: 'auth-ok', publicId, deviceId: binding.deviceId, sessionId: session.id, expiresAt: message.expiresAt };
    const desktopKey = await P.importPublicKey(binding.desktopPublicKey);
    if (!await P.verify(desktopKey, message.signature, body)) return;
    session.authorized = true;
    commandSeq = 0;
    setStatus('online', '已授權，等待畫面');
    showNotice('', false);
  }

  async function sendSignal(data) {
    if (!session?.authorized) return;
    const body = { type: 'signal', publicId, sessionId: session.id, from: 'phone', data };
    send({ ...body, signature: await P.sign(keys.privateKey, body) });
  }

  async function handleSignal(message) {
    if (!binding || !session?.authorized || message.sessionId !== session.id || message.from !== 'desktop') return;
    const body = { type: 'signal', publicId, sessionId: session.id, from: 'desktop', data: message.data };
    const desktopKey = await P.importPublicKey(binding.desktopPublicKey);
    if (!await P.verify(desktopKey, message.signature, body)) return;
    if (message.data?.description) {
      await createPeer();
      await peer.setRemoteDescription(message.data.description);
      for (const candidate of pendingCandidates.splice(0)) await peer.addIceCandidate(candidate).catch(() => {});
      const answer = await peer.createAnswer();
      await peer.setLocalDescription(answer);
      await sendSignal({ description: peer.localDescription.toJSON() });
    }
    if (message.data?.candidate) {
      if (peer?.remoteDescription) await peer.addIceCandidate(message.data.candidate).catch(() => {});
      else pendingCandidates.push(message.data.candidate);
    }
  }

  async function createPeer() {
    closePeer();
    peer = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
    const activePeer = peer;
    peer.addEventListener('icecandidate', event => {
      if (event.candidate) sendSignal({ candidate: event.candidate.toJSON() }).catch(() => {});
    });
    peer.addEventListener('track', event => {
      clearTimeout(peerRecoveryTimer);
      attachRemoteVideo(event.streams[0] || new MediaStream([event.track]), activePeer);
      event.track.addEventListener('ended', () => {
        if (peer === activePeer) schedulePeerRecovery('畫面已中斷', 300);
      });
      setStatus('online', '手機正在控制');
      showNotice('', false);
    });
    peer.addEventListener('datachannel', event => {
      channel = event.channel;
      channel.addEventListener('open', () => setStatus('online', '手機正在控制'));
      channel.addEventListener('close', releaseAll);
      channel.addEventListener('message', channelEvent => {
        const packet = P.parseMessage(channelEvent.data);
        if (packet?.type === 'encounter-alert') setEncounterAlert(packet.kind, packet.volume);
        else if (packet?.type === 'party-state') setPartyState(packet);
      });
    });
    peer.addEventListener('connectionstatechange', () => {
      if (peer !== activePeer) return;
      if (activePeer.connectionState === 'connected') {
        clearTimeout(peerRecoveryTimer);
        setStatus('online', '手機正在控制');
      } else if (activePeer.connectionState === 'failed') {
        setStatus('offline', '串流中斷');
        schedulePeerRecovery('正在自動重建畫面', 300);
      } else if (activePeer.connectionState === 'disconnected') {
        setStatus('offline', '串流暫停');
        schedulePeerRecovery('正在自動重建畫面', 1600);
      }
    });
  }

  function attachRemoteVideo(stream, activePeer) {
    clearTimeout(videoPlaybackTimer);
    video.pause();
    video.srcObject = null;
    video.srcObject = stream;
    video.muted = true;
    video.autoplay = true;
    video.playsInline = true;
    const play = () => video.play().catch(() => {});
    video.addEventListener('loadedmetadata', play, { once: true });
    video.addEventListener('canplay', play, { once: true });
    requestAnimationFrame(play);
    videoPlaybackTimer = setTimeout(() => {
      if (peer !== activePeer || document.hidden || video.readyState >= 2 && video.videoWidth > 0) {
        videoPlaybackRetries = 0;
        return;
      }
      if (videoPlaybackRetries < 2 && sendCommand({ kind: 'restart-stream' })) {
        videoPlaybackRetries += 1;
        setStatus('connecting', '正在重新取得畫面');
        showNotice('影像沒有有效畫格，正在要求電腦重新抓取遊戲分頁。');
        videoPlaybackTimer = setTimeout(() => {
          if (peer === activePeer && (video.readyState < 2 || !video.videoWidth)) {
            restartConnection('正在重新建立影像連線');
          }
        }, 5000);
        return;
      }
      videoPlaybackRetries = 0;
      restartConnection('正在重新建立影像連線');
    }, 4500);
  }

  function closePeer() {
    clearTimeout(peerRecoveryTimer);
    clearTimeout(videoPlaybackTimer);
    releaseAll();
    try { channel?.close(); } catch { /* ignore */ }
    try { peer?.close(); } catch { /* ignore */ }
    channel = null;
    peer = null;
    setEncounterAlert('', 0);
    if (video.srcObject) video.srcObject = null;
  }

  function sendCommand(command) {
    if (channel?.readyState !== 'open' || !session?.authorized) return false;
    channel.send(JSON.stringify({ type: 'command', seq: ++commandSeq, timestamp: Date.now(), command }));
    return true;
  }

  function keyDown(code) {
    if (heldCodes.has(code)) return;
    heldCodes.add(code);
    sendCommand({ kind: 'key', code, phase: 'down' });
  }

  function keyUp(code) {
    if (!heldCodes.has(code)) return;
    heldCodes.delete(code);
    sendCommand({ kind: 'key', code, phase: 'up' });
  }

  function releaseAll() {
    for (const code of [...heldCodes]) keyUp(code);
    heldCodes.clear();
  }

  function videoPoint(event) {
    const rect = video.getBoundingClientRect();
    const intrinsicRatio = (video.videoWidth || rect.width) / (video.videoHeight || rect.height);
    const rectRatio = rect.width / rect.height;
    let width = rect.width;
    let height = rect.height;
    let left = rect.left;
    let top = rect.top;
    if (intrinsicRatio > rectRatio) {
      height = width / intrinsicRatio;
      top += (rect.height - height) / 2;
    } else {
      width = height * intrinsicRatio;
      left += (rect.width - width) / 2;
    }
    return {
      x: Math.max(0, Math.min(1, (event.clientX - left) / width)),
      y: Math.max(0, Math.min(1, (event.clientY - top) / height))
    };
  }

  async function handleMessage(event) {
    const message = P.parseMessage(event.data);
    if (!message || message.publicId !== publicId || message.v !== 1) return;
    if (message.type === 'service-info') {
      if (Array.isArray(message.iceServers) && message.iceServers.length) iceServers = message.iceServers;
      if (!message.desktopOnline) {
        setStatus('offline', '電腦離線');
        showNotice('家中電腦未開啟遠端服務。此頁會自動等待電腦上線。');
        return;
      }
      await authenticate();
    } else if (message.type === 'desktop-online') {
      await authenticate();
    } else if (message.type === 'pair-approved') await handlePairApproved(message);
    else if (message.type === 'auth-challenge') await handleAuthChallenge(message);
    else if (message.type === 'auth-ok') await handleAuthOk(message);
    else if (message.type === 'signal') await handleSignal(message);
    else if (message.type === 'desktop-offline') {
      setStatus('offline', '電腦離線');
      showNotice('家中電腦未開啟遠端服務。');
      closePeer();
    } else if (message.type === 'session-closed') {
      closePeer();
      session = null;
      if (message.reason === 'ready' || message.reason === 'session-expired') setTimeout(() => authenticate().catch(() => {}), 300);
      else {
        setStatus('offline', '工作階段已結束');
        showNotice(message.reason === 'sensitive-page' ? '電腦目前顯示登入或安全畫面，串流已暫停。' : '遠端工作階段已結束。');
      }
    } else if (message.type === 'pong' && message.sentAt) latency.textContent = `${Math.max(0, Date.now() - Number(message.sentAt))} ms`;
  }

  function connect() {
    clearTimeout(reconnectTimer);
    clearInterval(pingTimer);
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const current = new WebSocket(`${scheme}//${location.host}/ws`);
    socket = current;
    current.addEventListener('open', () => {
      if (socket !== current) return;
      send({ type: 'register-phone' });
      clearInterval(pingTimer);
      pingTimer = setInterval(() => send({ type: 'ping', sentAt: Date.now() }), 15000);
    });
    current.addEventListener('message', event => {
      if (socket !== current) return;
      handleMessage(event).catch(error => showNotice(error.message));
    });
    current.addEventListener('close', () => {
      if (socket !== current) return;
      socket = null;
      clearInterval(pingTimer);
      closePeer();
      setStatus('offline', '重新連線中');
      reconnectTimer = setTimeout(connect, 2000);
    });
    current.addEventListener('error', () => {
      if (socket === current) showNotice('無法連上遠端服務。');
    });
  }

  function restartConnection(label = '正在重新取得畫面') {
    clearTimeout(reconnectTimer);
    clearTimeout(pairRetryTimer);
    clearInterval(pingTimer);
    releaseAll();
    send({ type: 'phone-left' });
    const previous = socket;
    socket = null;
    try { previous?.close(); } catch { /* ignore */ }
    closePeer();
    session = null;
    pendingCandidates = [];
    lastRecoveryAt = Date.now();
    setStatus('connecting', label);
    showNotice('', false);
    connect();
  }

  function recoverAfterWake() {
    if (Date.now() - lastRecoveryAt < 4500) return;
    clearTimeout(wakeTimer);
    wakeTimer = setTimeout(() => {
      if (!document.hidden && Date.now() - lastRecoveryAt >= 4500) restartConnection('正在恢復畫面');
    }, 600);
  }

  function schedulePeerRecovery(label, delay) {
    clearTimeout(peerRecoveryTimer);
    peerRecoveryTimer = setTimeout(() => {
      if (!document.hidden) restartConnection(label);
    }, delay);
  }

  function beginFreshPairing() {
    if (!readPairingIntent()) return;
    binding = null;
    session = null;
    closePeer();
    restartConnection('正在送出配對申請');
  }

  document.querySelectorAll('[data-code]').forEach(button => {
    const code = button.dataset.code;
    const hold = code.startsWith('Arrow') || code === 'ShiftLeft';
    button.addEventListener('pointerdown', event => {
      event.preventDefault();
      button.setPointerCapture?.(event.pointerId);
      if (hold) keyDown(code);
      else sendCommand({ kind: 'key', code, phase: 'press' });
    });
    if (hold) {
      button.addEventListener('pointerup', () => keyUp(code));
      button.addEventListener('pointercancel', () => keyUp(code));
      button.addEventListener('lostpointercapture', () => keyUp(code));
    }
  });
  document.addEventListener('pointerdown', unlockEncounterAudio, { capture: true });
  document.addEventListener('selectstart', event => {
    if (!(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target?.isContentEditable)) event.preventDefault();
  });
  document.addEventListener('selectionchange', () => {
    const active = document.activeElement;
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || active?.isContentEditable) return;
    const selection = window.getSelection?.();
    if (selection && selection.rangeCount) selection.removeAllRanges();
  });
  document.addEventListener('contextmenu', event => {
    if (document.getElementById('app')?.contains(event.target)) event.preventDefault();
  });
  document.addEventListener('dragstart', event => {
    if (document.getElementById('app')?.contains(event.target)) event.preventDefault();
  });

  function clampPan() {
    const maxX = videoShell.clientWidth * Math.max(0, viewScale - 1) / 2;
    const maxY = videoShell.clientHeight * Math.max(0, viewScale - 1) / 2;
    panX = Math.max(-maxX, Math.min(maxX, panX));
    panY = Math.max(-maxY, Math.min(maxY, panY));
  }

  function applyViewTransform() {
    clampPan();
    videoShell.style.setProperty('--view-scale', String(viewScale));
    videoShell.style.setProperty('--pan-x', `${panX}px`);
    videoShell.style.setProperty('--pan-y', `${panY}px`);
    zoomButton.textContent = `縮放 ${viewScale}×`;
    syncShortcutPositions();
  }

  function syncShortcutPositions() {
    const shellWidth = videoShell.clientWidth || 1;
    const shellHeight = videoShell.clientHeight || 1;
    const ratio = (video.videoWidth || 16) / (video.videoHeight || 9);
    const shellRatio = shellWidth / shellHeight;
    const baseHeight = ratio > shellRatio ? shellWidth / ratio : shellHeight;
    const letterbox = Math.max(0, (shellHeight - baseHeight * viewScale) / 2);
    const shortcutOffset = Math.max(45, Math.round(letterbox - 42));
    videoShell.style.setProperty('--team-y', `${shortcutOffset}px`);
    videoShell.style.setProperty('--menu-bottom', `${Math.max(76, shortcutOffset)}px`);
  }

  function setViewScale(scale, reset = false) {
    viewScale = scale;
    if (reset || scale === 1) {
      panX = 0;
      panY = 0;
    }
    applyViewTransform();
  }

  function setPanMode(enabled) {
    panMode = enabled;
    panGesture = null;
    if (enabled) setMouseMode(false);
    videoShell.classList.toggle('pan-active', enabled);
    panButton.setAttribute('aria-pressed', String(enabled));
    panButton.textContent = enabled ? '移動中' : '移動畫面';
  }

  function setMouseMode(enabled) {
    mouseMode = enabled;
    mouseGesture = null;
    if (enabled && panMode) {
      panMode = false;
      panGesture = null;
      videoShell.classList.remove('pan-active');
      panButton.setAttribute('aria-pressed', 'false');
      panButton.textContent = '移動畫面';
    }
    videoShell.classList.toggle('mouse-active', enabled);
    mouseButton.setAttribute('aria-pressed', String(enabled));
    mouseButton.textContent = enabled ? '滑鼠中' : '滑鼠';
  }

  video.addEventListener('pointerdown', event => {
    event.preventDefault();
    video.setPointerCapture?.(event.pointerId);
    if (panMode) {
      panGesture = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, panX, panY };
      return;
    }
    if (mouseMode) {
      mouseGesture = {
        pointerId: event.pointerId, lastX: event.clientX, lastY: event.clientY,
        distance: 0
      };
      return;
    }
    videoGesture = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, moved: false };
    sendCommand({ kind: 'pointer', phase: 'down', ...videoPoint(event), button: 0 });
  });
  video.addEventListener('pointermove', event => {
    if (!video.hasPointerCapture?.(event.pointerId)) return;
    event.preventDefault();
    if (panMode && panGesture?.pointerId === event.pointerId) {
      panX = panGesture.panX + event.clientX - panGesture.startX;
      panY = panGesture.panY + event.clientY - panGesture.startY;
      applyViewTransform();
      return;
    }
    if (mouseMode && mouseGesture?.pointerId === event.pointerId) {
      const rect = video.getBoundingClientRect();
      const dx = event.clientX - mouseGesture.lastX;
      const dy = event.clientY - mouseGesture.lastY;
      mouseGesture.lastX = event.clientX;
      mouseGesture.lastY = event.clientY;
      mouseGesture.distance += Math.hypot(dx, dy);
      if (dx || dy) sendCommand({
        kind: 'pointer', phase: 'move-relative',
        dx: dx / Math.max(1, rect.width), dy: dy / Math.max(1, rect.height), button: 0
      });
      return;
    }
    if (videoGesture?.pointerId === event.pointerId
        && Math.hypot(event.clientX - videoGesture.startX, event.clientY - videoGesture.startY) > 8) {
      videoGesture.moved = true;
    }
    sendCommand({ kind: 'pointer', phase: 'move', ...videoPoint(event), button: 0 });
  });
  const finishPointer = (event, cancelled = false) => {
    event.preventDefault();
    if (panMode) {
      panGesture = null;
      return;
    }
    if (mouseMode) {
      if (!cancelled && mouseGesture?.pointerId === event.pointerId && mouseGesture.distance < 8) {
        sendCommand({ kind: 'pointer', phase: 'click-current', button: 0 });
      }
      mouseGesture = null;
      return;
    }
    const point = videoPoint(event);
    sendCommand({ kind: 'pointer', phase: 'up', ...point, button: 0 });
    if (!cancelled && videoGesture?.pointerId === event.pointerId && !videoGesture.moved) {
      sendCommand({ kind: 'pointer', phase: 'click', ...point, button: 0 });
    }
    videoGesture = null;
  };
  video.addEventListener('pointerup', event => finishPointer(event));
  video.addEventListener('pointercancel', event => finishPointer(event, true));

  document.querySelector('#text-form').addEventListener('submit', event => {
    event.preventDefault();
    const input = document.querySelector('#text-input');
    if (input.value && sendCommand({ kind: 'text', text: input.value })) {
      input.value = '';
      textPanel.hidden = true;
    }
  });
  document.querySelector('#text-toggle').addEventListener('click', () => {
    textPanel.hidden = false;
    requestAnimationFrame(() => document.querySelector('#text-input').focus());
  });
  document.querySelector('#close-text').addEventListener('click', () => { textPanel.hidden = true; });
  zoomButton.addEventListener('click', () => {
    const levels = [1, 1.5, 2, 2.5];
    setViewScale(levels[(levels.indexOf(viewScale) + 1) % levels.length], true);
  });
  panButton.addEventListener('click', () => setPanMode(!panMode));
  mouseButton.addEventListener('click', () => setMouseMode(!mouseMode));
  document.querySelector('#addon-settings').addEventListener('click', () => sendCommand({ kind: 'addon', action: 'toggle-settings' }));
  function sendQuickKey(button, code) {
    if (!sendCommand({ kind: 'key', code, phase: 'press' })) {
      showNotice('遠端畫面尚未連線，請稍後再試。');
      return;
    }
    button.dataset.sent = 'true';
    setTimeout(() => { delete button.dataset.sent; }, 280);
  }
  document.querySelector('#auto-toggle').addEventListener('click', event => sendQuickKey(event.currentTarget, 'KeyV'));
  document.querySelector('#throw-ball').addEventListener('click', event => sendQuickKey(event.currentTarget, 'KeyB'));
  function focusGameInterface() {
    const portrait = matchMedia('(orientation: portrait)').matches;
    setViewScale(portrait ? 2.5 : 1.5, true);
  }
  document.querySelectorAll('[data-ui-action]').forEach(button => {
    button.addEventListener('click', () => {
      if (!sendCommand({ kind: 'addon', action: button.dataset.uiAction })) {
        showNotice('遠端畫面尚未連線，請稍後再試。');
        return;
      }
      button.dataset.sent = 'true';
      setTimeout(() => { delete button.dataset.sent; }, 280);
      focusGameInterface();
    });
  });
  document.querySelector('#reload-game').addEventListener('click', () => sendCommand({ kind: 'reload' }));
  document.querySelector('#restart-stream').addEventListener('click', () => {
    if (sendCommand({ kind: 'restart-stream' })) {
      videoPlaybackRetries = 0;
      setStatus('connecting', '正在重新取得畫面');
      showNotice('已要求電腦重新抓取目前遊戲分頁。');
      return;
    }
    restartConnection('正在手動重連');
  });
  document.querySelector('#fullscreen').addEventListener('click', () => document.querySelector('#video-shell').requestFullscreen?.());
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      hiddenAt = Date.now();
      releaseAll();
      return;
    }
    if (hiddenAt && Date.now() - hiddenAt >= 700) recoverAfterWake();
    hiddenAt = 0;
  });
  addEventListener('pageshow', event => {
    if (event.persisted || (session?.authorized && !video.srcObject)) recoverAfterWake();
  });
  addEventListener('online', recoverAfterWake);
  addEventListener('hashchange', beginFreshPairing);
  matchMedia('(orientation: portrait)').addEventListener('change', event => setViewScale(event.matches ? 2 : 1, true));
  video.addEventListener('loadedmetadata', syncShortcutPositions);
  addEventListener('resize', applyViewTransform);
  addEventListener('pagehide', () => { releaseAll(); send({ type: 'phone-left' }); });
  addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    installPrompt = event;
    document.querySelector('#install-pwa').hidden = false;
  });
  document.querySelector('#install-pwa').addEventListener('click', async () => {
    await installPrompt?.prompt();
    installPrompt = null;
    document.querySelector('#install-pwa').hidden = true;
  });

  (async () => {
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(publicId)) {
      setStatus('offline', '網址無效');
      showNotice('這不是有效的專屬網址。');
      return;
    }
    readPairingIntent();
    applyViewTransform();
    await prepareIdentity();
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
    connect();
  })().catch(error => showNotice(error.message));
})();
