(function (global) {
  "use strict";

  const STORAGE_KEY = "cnkd_room_code";
  const PEER_PREFIX = "cnkd-v1-host-";
  const PEERJS_CDNS = [
    "https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js",
    "https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js",
  ];

  const ICE_SERVERS = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    { urls: "stun:stun2.l.google.com:19302" },
    { urls: "stun:global.stun.twilio.com:3478" },
  ];

  let peerJsPromise = null;

  function loadPeerJs() {
    if (typeof global.Peer === "function") {
      return Promise.resolve(global.Peer);
    }
    if (peerJsPromise) return peerJsPromise;

    peerJsPromise = new Promise(function (resolve, reject) {
      let idx = 0;
      function tryNext() {
        if (typeof global.Peer === "function") {
          resolve(global.Peer);
          return;
        }
        if (idx >= PEERJS_CDNS.length) {
          peerJsPromise = null;
          reject(new Error("PeerJS CDN unavailable"));
          return;
        }
        const script = document.createElement("script");
        script.src = PEERJS_CDNS[idx++];
        script.async = true;
        script.onload = function () {
          if (typeof global.Peer === "function") {
            resolve(global.Peer);
          } else {
            tryNext();
          }
        };
        script.onerror = function () {
          tryNext();
        };
        document.head.appendChild(script);
      }
      tryNext();
    });

    return peerJsPromise;
  }

  function sanitizeRoomCode(raw) {
    return String(raw || "")
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .slice(0, 16);
  }

  function generateRoomCode() {
    return String(Math.floor(1000 + Math.random() * 9000));
  }

  function getUrlRoomCode() {
    try {
      const params = new URLSearchParams(global.location.search);
      return sanitizeRoomCode(params.get("room") || params.get("code") || "");
    } catch (_) {
      return "";
    }
  }

  function getStoredRoomCode() {
    try {
      return sanitizeRoomCode(global.localStorage.getItem(STORAGE_KEY) || "");
    } catch (_) {
      return "";
    }
  }

  function saveRoomCode(code) {
    const clean = sanitizeRoomCode(code);
    if (!clean) return "";
    try {
      global.localStorage.setItem(STORAGE_KEY, clean);
    } catch (_) {}
    return clean;
  }

  function getInitialRoomCode(autoGenerate) {
    const fromUrl = getUrlRoomCode();
    if (fromUrl) {
      saveRoomCode(fromUrl);
      return fromUrl;
    }
    const fromStorage = getStoredRoomCode();
    if (fromStorage) {
      return fromStorage;
    }
    if (autoGenerate) {
      const generated = generateRoomCode();
      saveRoomCode(generated);
      return generated;
    }
    return "";
  }

  function buildRoleUrl(pageName, roomCode) {
    const clean = sanitizeRoomCode(roomCode);
    try {
      const url = new URL(pageName, global.location.href);
      if (clean) {
        url.searchParams.set("room", clean);
      } else {
        url.searchParams.delete("room");
      }
      return url.toString();
    } catch (_) {
      return clean ? pageName + "?room=" + encodeURIComponent(clean) : pageName;
    }
  }

  function nextMsgId() {
    return Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 9);
  }

  function createClient(options) {
    const role = options.role || "player"; // "host" | "projector" | "player"
    const onMessage = typeof options.onMessage === "function" ? options.onMessage : function () {};
    const onStatusChange = typeof options.onStatusChange === "function" ? options.onStatusChange : function () {};
    const onPeerConnected = typeof options.onPeerConnected === "function" ? options.onPeerConnected : function () {};

    let roomCode = sanitizeRoomCode(options.roomCode || "");
    let destroyed = false;
    let generation = 0;

    // Deduplication ring buffer
    const seenIds = new Set();
    function markSeen(id) {
      if (!id) return false;
      if (seenIds.has(id)) return true;
      seenIds.add(id);
      if (seenIds.size > 500) {
        const first = seenIds.values().next().value;
        seenIds.delete(first);
      }
      return false;
    }

    // Transport handles
    let bc = null;
    let sseSource = null;
    let sseEnabled = global.location && global.location.protocol !== "file:";
    let peer = null;
    let hostConn = null;
    const clientConns = new Map(); // peerId -> { conn, role }
    let retryTimer = null;
    let hostIdRetryCount = 0;

    // Status tracking
    const status = {
      roomCode: roomCode,
      peerReady: false,
      peerState: "connecting", // "idle" | "connecting" | "online" | "offline" | "error"
      peerError: "",
      hostConnected: false,
      projectorCount: 0,
      playerCount: 0,
      totalPeers: 0,
    };

    function emitStatus() {
      let proj = 0;
      let play = 0;
      clientConns.forEach(function (entry) {
        if (!entry.conn || !entry.conn.open) return;
        if (entry.role === "projector") proj++;
        else if (entry.role === "player") play++;
      });
      status.roomCode = roomCode;
      status.projectorCount = proj;
      status.playerCount = play;
      status.totalPeers = proj + play;
      onStatusChange(Object.assign({}, status));
    }

    function clearRetryTimer() {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    }

    function teardownTransports() {
      clearRetryTimer();
      if (bc) {
        try {
          bc.close();
        } catch (_) {}
        bc = null;
      }
      if (sseSource) {
        try {
          sseSource.close();
        } catch (_) {}
        sseSource = null;
      }
      if (hostConn) {
        try {
          hostConn.close();
        } catch (_) {}
        hostConn = null;
      }
      clientConns.forEach(function (entry) {
        try {
          entry.conn.close();
        } catch (_) {}
      });
      clientConns.clear();
      if (peer) {
        try {
          peer.destroy();
        } catch (_) {}
        peer = null;
      }
      status.peerReady = false;
      status.hostConnected = false;
      status.peerError = "";
      status.peerState = roomCode ? "connecting" : "idle";
      emitStatus();
    }

    function handleEnvelope(env, via) {
      if (!env || typeof env !== "object") return;
      if (env._room && roomCode && env._room !== roomCode) return;
      if (env._mid && markSeen(env._mid)) return;

      // Filter by channel when non-host
      if (role !== "host" && env._ch && env._ch !== role && env._ch !== "all") {
        return;
      }

      const payload = env.payload !== undefined ? env.payload : env;
      onMessage(payload, { channel: env._ch || role, via: via, from: env._from || "" });
    }

    function setupBroadcastChannel(gen) {
      if (typeof global.BroadcastChannel === "undefined" || !roomCode) return;
      try {
        bc = new BroadcastChannel("cnkd_room_" + roomCode);
        bc.onmessage = function (ev) {
          if (destroyed || gen !== generation) return;
          handleEnvelope(ev.data, "bc");
        };
      } catch (_) {
        bc = null;
      }
    }

    function setupSse(gen) {
      if (!sseEnabled || typeof global.EventSource === "undefined" || !roomCode) return;
      try {
        const url = "/api/sync/events?room=" + encodeURIComponent(roomCode) + "&role=" + encodeURIComponent(role);
        sseSource = new EventSource(url);
        sseSource.onmessage = function (ev) {
          if (destroyed || gen !== generation) return;
          try {
            handleEnvelope(JSON.parse(ev.data), "sse");
          } catch (_) {}
        };
        sseSource.onerror = function () {
          // On static hosting (Firebase Hosting, Netlify, etc.), /api/sync/events is absent; close silently
          if (sseSource) {
            try {
              sseSource.close();
            } catch (_) {}
            sseSource = null;
          }
          sseEnabled = false;
        };
      } catch (_) {
        sseEnabled = false;
      }
    }

    function connectToHost(gen) {
      if (destroyed || gen !== generation || !peer || peer.destroyed || !roomCode) return;
      if (peer.disconnected) {
        try {
          peer.reconnect();
        } catch (_) {}
        return;
      }
      if (hostConn && hostConn.open) return;

      const hostPeerId = PEER_PREFIX + roomCode.toLowerCase();
      try {
        if (hostConn) {
          try {
            hostConn.close();
          } catch (_) {}
          hostConn = null;
        }
        const conn = peer.connect(hostPeerId, {
          reliable: true,
          serialization: "json",
          metadata: { role: role, roomCode: roomCode },
        });
        hostConn = conn;

        conn.on("open", function () {
          if (destroyed || gen !== generation) return;
          clearRetryTimer();
          status.hostConnected = true;
          status.peerState = "online";
          status.peerError = "";
          emitStatus();
          // Request full initial state from host immediately
          send(role, { type: role === "projector" ? "PROJECTOR_HELLO" : "PLAYER_HELLO" });
        });

        conn.on("data", function (data) {
          if (destroyed || gen !== generation) return;
          handleEnvelope(data, "webrtc");
        });

        conn.on("close", function () {
          if (destroyed || gen !== generation) return;
          if (hostConn === conn) hostConn = null;
          status.hostConnected = false;
          status.peerState = "connecting";
          emitStatus();
          scheduleClientReconnect(gen, 2200);
        });

        conn.on("error", function () {
          if (destroyed || gen !== generation) return;
          status.hostConnected = false;
          emitStatus();
          scheduleClientReconnect(gen, 2500);
        });
      } catch (_) {
        scheduleClientReconnect(gen, 2500);
      }
    }

    function scheduleClientReconnect(gen, delayMs) {
      if (destroyed || gen !== generation || role === "host" || !roomCode) return;
      clearRetryTimer();
      retryTimer = setTimeout(function () {
        retryTimer = null;
        if (destroyed || gen !== generation) return;
        if (!peer || peer.destroyed) {
          setupPeer(gen);
        } else {
          connectToHost(gen);
        }
      }, delayMs || 2500);
    }

    function setupPeer(gen) {
      if (destroyed || gen !== generation || !roomCode) return;

      status.peerState = "connecting";
      emitStatus();

      loadPeerJs()
        .then(function (PeerCtor) {
          if (destroyed || gen !== generation) return;

          const peerOptions = {
            debug: 0,
            config: { iceServers: ICE_SERVERS },
          };

          const desiredId = role === "host" ? PEER_PREFIX + roomCode.toLowerCase() : undefined;
          const p = desiredId ? new PeerCtor(desiredId, peerOptions) : new PeerCtor(peerOptions);
          peer = p;

          p.on("open", function () {
            if (destroyed || gen !== generation) return;
            hostIdRetryCount = 0;
            status.peerReady = true;
            status.peerError = "";
            if (role === "host") {
              status.peerState = "online";
              emitStatus();
            } else {
              emitStatus();
              connectToHost(gen);
            }
          });

          if (role === "host") {
            p.on("connection", function (conn) {
              if (destroyed || gen !== generation) return;
              const peerRole = conn.metadata && conn.metadata.role ? conn.metadata.role : "player";
              clientConns.set(conn.peer, { conn: conn, role: peerRole });

              conn.on("open", function () {
                if (destroyed || gen !== generation) return;
                emitStatus();
                onPeerConnected({
                  peerId: conn.peer,
                  role: peerRole,
                  sendDirect: function (channel, payload) {
                    if (!conn.open) return;
                    const env = {
                      _mid: nextMsgId(),
                      _room: roomCode,
                      _ch: channel,
                      _from: role,
                      payload: payload,
                    };
                    try {
                      conn.send(env);
                    } catch (_) {}
                  },
                });
              });

              conn.on("data", function (data) {
                if (destroyed || gen !== generation) return;
                handleEnvelope(data, "webrtc");
              });

              conn.on("close", function () {
                clientConns.delete(conn.peer);
                if (!destroyed && gen === generation) emitStatus();
              });

              conn.on("error", function () {
                clientConns.delete(conn.peer);
                if (!destroyed && gen === generation) emitStatus();
              });
            });
          }

          p.on("disconnected", function () {
            if (destroyed || gen !== generation) return;
            status.peerReady = false;
            status.peerState = "connecting";
            emitStatus();
            clearRetryTimer();
            retryTimer = setTimeout(function () {
              retryTimer = null;
              if (destroyed || gen !== generation || !peer || peer.destroyed) return;
              try {
                peer.reconnect();
              } catch (_) {
                setupPeer(gen);
              }
            }, 2000);
          });

          p.on("error", function (err) {
            if (destroyed || gen !== generation) return;
            const errType = err && err.type ? err.type : "network";

            if (role === "host" && errType === "unavailable-id") {
              // Previous host tab may still be releasing the signaling socket after refresh
              if (hostIdRetryCount < 6) {
                hostIdRetryCount++;
                status.peerState = "connecting";
                status.peerError = "Đang khôi phục mã phòng...";
                emitStatus();
                try {
                  p.destroy();
                } catch (_) {}
                peer = null;
                clearRetryTimer();
                retryTimer = setTimeout(function () {
                  retryTimer = null;
                  setupPeer(gen);
                }, 1800);
                return;
              }
              status.peerState = "error";
              status.peerError = "Mã phòng đang được dùng ở tab khác";
              emitStatus();
              return;
            }

            if (role !== "host" && errType === "peer-unavailable") {
              status.hostConnected = false;
              status.peerState = "connecting";
              status.peerError = "Đang chờ bảng điều khiển...";
              emitStatus();
              scheduleClientReconnect(gen, 2200);
              return;
            }

            status.peerError = errType;
            if (role !== "host") {
              status.hostConnected = false;
              scheduleClientReconnect(gen, 3000);
            } else {
              status.peerState = "connecting";
              clearRetryTimer();
              retryTimer = setTimeout(function () {
                retryTimer = null;
                if (destroyed || gen !== generation) return;
                if (peer && !peer.destroyed && peer.disconnected) {
                  try {
                    peer.reconnect();
                  } catch (_) {}
                }
              }, 3000);
            }
            emitStatus();
          });
        })
        .catch(function () {
          if (destroyed || gen !== generation) return;
          status.peerState = "offline";
          status.peerError = "Không tải được máy chủ kết nối trực tuyến";
          emitStatus();
        });
    }

    function send(channel, payload) {
      if (destroyed || !roomCode) return;
      const env = {
        _mid: nextMsgId(),
        _room: roomCode,
        _ch: channel || "all",
        _from: role,
        payload: payload,
      };
      markSeen(env._mid);

      // 1. Same-browser BroadcastChannel
      if (bc) {
        try {
          bc.postMessage(env);
        } catch (_) {}
      }

      // 2. Cross-device WebRTC DataChannel (PeerJS)
      if (role === "host") {
        clientConns.forEach(function (entry) {
          if (!entry.conn || !entry.conn.open) return;
          if (channel && channel !== "all" && entry.role && entry.role !== channel) return;
          try {
            entry.conn.send(env);
          } catch (_) {}
        });
      } else if (hostConn && hostConn.open) {
        try {
          hostConn.send(env);
        } catch (_) {}
      }

      // 3. Local dev/LAN SSE relay (auto-disables cleanly on static hosting)
      if (sseEnabled && global.location && global.location.protocol !== "file:") {
        fetch("/api/sync/send", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(env),
        })
          .then(function (res) {
            if (!res.ok) sseEnabled = false;
          })
          .catch(function () {
            sseEnabled = false;
          });
      }
    }

    function start() {
      generation++;
      const gen = generation;
      teardownTransports();
      if (!roomCode) {
        status.peerState = "idle";
        emitStatus();
        return;
      }
      setupBroadcastChannel(gen);
      setupSse(gen);
      setupPeer(gen);
    }

    function setRoomCode(nextCode) {
      const clean = sanitizeRoomCode(nextCode);
      if (!clean) return roomCode;
      roomCode = clean;
      saveRoomCode(clean);
      hostIdRetryCount = 0;
      start();
      return roomCode;
    }

    function handleWake() {
      if (destroyed || !roomCode) return;
      if (role !== "host" && (!hostConn || !hostConn.open)) {
        if (peer && !peer.destroyed) {
          if (peer.disconnected) {
            try {
              peer.reconnect();
            } catch (_) {}
          } else {
            connectToHost(generation);
          }
        } else {
          setupPeer(generation);
        }
      } else if (role === "host" && peer && !peer.destroyed && peer.disconnected) {
        try {
          peer.reconnect();
        } catch (_) {}
      }
    }

    function onVisibility() {
      if (document.visibilityState === "visible") {
        handleWake();
      }
    }

    global.addEventListener("online", handleWake);
    document.addEventListener("visibilitychange", onVisibility);

    function destroy() {
      destroyed = true;
      global.removeEventListener("online", handleWake);
      document.removeEventListener("visibilitychange", onVisibility);
      teardownTransports();
    }

    start();

    return {
      send: send,
      setRoomCode: setRoomCode,
      getRoomCode: function () {
        return roomCode;
      },
      getStatus: function () {
        return Object.assign({}, status);
      },
      reconnect: handleWake,
      destroy: destroy,
    };
  }

  global.GameSync = {
    sanitizeRoomCode: sanitizeRoomCode,
    generateRoomCode: generateRoomCode,
    getUrlRoomCode: getUrlRoomCode,
    getStoredRoomCode: getStoredRoomCode,
    saveRoomCode: saveRoomCode,
    getInitialRoomCode: getInitialRoomCode,
    buildRoleUrl: buildRoleUrl,
    createClient: createClient,
  };
})(window);
