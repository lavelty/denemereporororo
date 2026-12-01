const express = require("express");
const http = require("http");
const https = require("https");
const { Server } = require("socket.io");
const mineflayer = require("mineflayer");
const { SocksClient } = require("socks");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;

app.use(express.static("public"));
app.use(express.json());

// Global error safety to prevent any crash
process.on("uncaughtException", (err) => {
  console.error("[UncaughtException]", err);
});
process.on("unhandledRejection", (reason) => {
  console.error("[UnhandledRejection]", reason);
});

let isRunning = false;
let queueAbort = false;
let currentConfig = null;
let activeBots = new Map(); // index -> bot
let pendingBots = new Set(); // set of connecting bots
let botTimers = new Map(); // index -> { chatTimer, moveTimer, stopMoveTimeout, reconnectTimeout }

function fetchUrlText(url) {
  return new Promise((resolve) => {
    https
      .get(url, { timeout: 5000 }, (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => resolve(data));
      })
      .on("error", () => resolve(""));
  });
}

async function testSocksProxy(proxyStr, type, destHost, destPort) {
  const [host, portStr] = proxyStr.split(":");
  const port = Number(portStr);
  if (!host || !port) return null;
  const start = Date.now();
  try {
    const info = await SocksClient.createConnection({
      proxy: { host, port, type },
      command: "connect",
      destination: { host: destHost, port: destPort },
      timeout: 3500,
    });
    info.socket.destroy();
    const prefix = type === 5 ? "socks5://" : "socks4://";
    return { proxy: prefix + proxyStr, ms: Date.now() - start };
  } catch {
    return null;
  }
}

// API to fetch and live-test free public SOCKS5/SOCKS4 proxies from multiple sources
app.get("/api/fetch-proxies", async (req, res) => {
  try {
    const destHost = (req.query.host || "").trim() || "1.1.1.1";
    const destPort = Number(req.query.port) || (req.query.host ? 25565 : 80);

    const [ps5, ps4, mono5, speed5, hook5] = await Promise.all([
      fetchUrlText("https://api.proxyscrape.com/v2/?request=displayproxies&protocol=socks5&timeout=3000&country=all"),
      fetchUrlText("https://api.proxyscrape.com/v2/?request=displayproxies&protocol=socks4&timeout=3000&country=all"),
      fetchUrlText("https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt"),
      fetchUrlText("https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt"),
      fetchUrlText("https://raw.githubusercontent.com/hookzof/socks5_list/master/proxy.txt"),
    ]);

    const parseList = (raw) =>
      raw
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && /^\d+\.\d+\.\d+\.\d+:\d+$/.test(s));

    const s5Set = new Set([
      ...parseList(ps5),
      ...parseList(mono5),
      ...parseList(speed5).slice(0, 120),
      ...parseList(hook5).slice(0, 120),
    ]);
    const s4Set = new Set(parseList(ps4).slice(0, 100));

    const candidates = [
      ...Array.from(s5Set).slice(0, 260).map((p) => ({ p, type: 5 })),
      ...Array.from(s4Set).slice(0, 80).map((p) => ({ p, type: 4 })),
    ];

    const workingItems = [];
    const batchSize = 85;
    for (let i = 0; i < candidates.length && workingItems.length < 70; i += batchSize) {
      const batch = candidates.slice(i, i + batchSize);
      const results = await Promise.all(batch.map((c) => testSocksProxy(c.p, c.type, destHost, destPort)));
      for (const r of results) {
        if (r) workingItems.push(r);
      }
    }

    let working = workingItems.sort((a, b) => a.ms - b.ms).map((item) => item.proxy);

    // Fallback to 1.1.1.1:80 if target server was unreachable/offline during test
    if (working.length === 0 && destHost !== "1.1.1.1") {
      const fallbackRes = await Promise.all(
        candidates.slice(0, 120).map((c) => testSocksProxy(c.p, c.type, "1.1.1.1", 80))
      );
      working = fallbackRes
        .filter(Boolean)
        .sort((a, b) => a.ms - b.ms)
        .map((item) => item.proxy);
    }

    res.json({ success: true, count: working.length, proxies: working });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

function clearTimersForIndex(index) {
  const timers = botTimers.get(index);
  if (!timers) return;
  if (timers.chatTimer) clearInterval(timers.chatTimer);
  if (timers.moveTimer) clearInterval(timers.moveTimer);
  if (timers.stopMoveTimeout) clearTimeout(timers.stopMoveTimeout);
  if (timers.reconnectTimeout) clearTimeout(timers.reconnectTimeout);
  botTimers.delete(index);
}

function stopAllBots() {
  isRunning = false;
  queueAbort = true;
  currentConfig = null;

  for (const [index] of botTimers) {
    clearTimersForIndex(index);
  }

  // Abort any bots currently connecting
  for (const bot of pendingBots) {
    try {
      bot.on("error", () => {});
      bot.removeAllListeners();
      bot.quit();
      if (bot._client) {
        bot._client.on("error", () => {});
        bot._client.end();
      }
    } catch (_) {}
  }
  pendingBots.clear();

  // Quit all active in-game bots
  for (const [index, bot] of activeBots) {
    try {
      bot.on("error", () => {});
      bot.removeAllListeners();
      bot.quit();
      if (bot._client) {
        bot._client.on("error", () => {});
        bot._client.end();
      }
    } catch (_) {}
  }
  activeBots.clear();
}

function setupBotActivity(bot, config, index, username) {
  const timers = botTimers.get(index) || {};

  // Chat timer (optional)
  const enableChat = config.enableChat === true || config.enableChat === "true";
  if (enableChat && config.message && config.message.trim()) {
    const chatInterval = Math.max(Number(config.chatIntervalMs) || 5000, 1000);
    const sendChatMsg = () => {
      if (!isRunning || queueAbort || !bot.player) return;
      try {
        bot.chat(config.message.trim());
        io.emit("log", `[${username}] mesaj gönderdi.`);
      } catch (err) {
        io.emit("log", `[${username}] mesaj hatası: ${err.message}`);
      }
    };
    timers.stopMoveTimeout = setTimeout(sendChatMsg, 2000);
    timers.chatTimer = setInterval(sendChatMsg, chatInterval);
  }

  // Micro-movement / look to prevent AFK kick
  const enableMove = config.enableMove !== false && config.enableMove !== "false";
  if (enableMove) {
    const moveInterval = Math.max(Number(config.moveIntervalMs) || 2000, 500);
    timers.moveTimer = setInterval(() => {
      if (!isRunning || queueAbort || !bot.entity) return;
      try {
        const yaw = (Math.random() * 360 - 180) * (Math.PI / 180);
        if (typeof bot.look === "function") {
          Promise.resolve(bot.look(yaw, 0, true)).catch(() => {});
        }
        bot.setControlState("forward", true);
        timers.stopMoveTimeout = setTimeout(() => {
          try {
            bot.setControlState("forward", false);
          } catch (_) {}
        }, 250);
      } catch (_) {}
    }, moveInterval);
  }

  botTimers.set(index, timers);
}

function setupAutoAuth(bot, config, index, username) {
  const enableAutoAuth = config.enableAutoAuth !== false && config.enableAutoAuth !== "false";
  const password = (config.authPassword || "BotSifre123!").trim() || "BotSifre123!";
  let isAuthenticated = false;
  let lastRegisterAt = 0;
  let lastLoginAt = 0;

  const handleServerText = (message, source) => {
    if (!isRunning || queueAbort || !message) return;
    const clean = String(message).trim();
    if (!clean) return;

    // Log server messages for the first bot so the user can see auth prompts / errors
    if (index === 0) {
      io.emit("log", `[${username} ${source}] ${clean.slice(0, 180)}`);
    }

    if (!enableAutoAuth || isAuthenticated) return;
    const lower = clean.toLowerCase();

    if (
      lower.includes("successfully registered") ||
      lower.includes("successfully logged") ||
      lower.includes("logged in!") ||
      lower.includes("başarıyla kayıt") ||
      lower.includes("başarıyla giriş") ||
      lower.includes("giriş başarılı") ||
      lower.includes("kayıt başarılı") ||
      lower.includes("giriş yaptın") ||
      lower.includes("kayıt oldun")
    ) {
      isAuthenticated = true;
      io.emit("log", `[${username}] otomatik kimlik doğrulama tamamlandı.`);
      return;
    }

    const now = Date.now();

    if (
      (lower.includes("/register") || lower.includes("/reg ") || lower.includes("/kayit") || lower.includes("/kayıt")) &&
      now - lastRegisterAt > 3500
    ) {
      lastRegisterAt = now;
      const cmd = lower.includes("/kayit") ? "/kayit" : lower.includes("/kayıt") ? "/kayıt" : "/register";
      const singleArgOnly =
        /\/(?:register|reg|kayit|kayıt)\s+[<\[][^\]>]+[\]>]\s*(?:$|[.,!])/i.test(clean) &&
        !/\/(?:register|reg|kayit|kayıt)\s+[<\[][^\]>]+[\]>]\s+[<\[][^\]>]+[\]>]/i.test(clean);
      const fullCmd = singleArgOnly ? `${cmd} ${password}` : `${cmd} ${password} ${password}`;

      setTimeout(() => {
        if (!isRunning || queueAbort || isAuthenticated) return;
        try {
          bot.chat(fullCmd);
          io.emit("log", `[${username}] otomatik kayıt komutu gönderdi (${cmd} ...).`);
        } catch (_) {}
      }, 600);
      return;
    }

    if (
      (lower.includes("/login") || /\s\/l\s/.test(lower) || lower.includes("/giris") || lower.includes("/giriş")) &&
      now - lastLoginAt > 3500
    ) {
      lastLoginAt = now;
      const cmd = lower.includes("/giris") ? "/giris" : lower.includes("/giriş") ? "/giriş" : "/login";

      setTimeout(() => {
        if (!isRunning || queueAbort || isAuthenticated) return;
        try {
          bot.chat(`${cmd} ${password}`);
          io.emit("log", `[${username}] otomatik giriş komutu gönderdi (${cmd} ...).`);
        } catch (_) {}
      }, 600);
    }
  };

  bot.on("messagestr", (msg) => handleServerText(msg, "Sunucu"));
  bot.on("title", (text) => handleServerText(text, "Başlık"));
}

function createProxyConnect(proxyStr, targetHost, targetPort) {
  if (!proxyStr || !proxyStr.trim()) return undefined;

  let protocol = "socks5";
  let raw = proxyStr.trim().replace(/\/+$/, "");
  if (raw.includes("://")) {
    const parts = raw.split("://");
    protocol = parts[0].toLowerCase();
    raw = parts[1];
  }

  let auth = null;
  let hostPort = raw;
  if (raw.includes("@")) {
    const authParts = raw.split("@");
    const userPass = authParts[0].split(":");
    auth = { userId: userPass[0], password: userPass[1] || "" };
    hostPort = authParts[1];
  } else {
    // support format ip:port:user:pass
    const colonParts = raw.split(":");
    if (colonParts.length === 4) {
      hostPort = `${colonParts[0]}:${colonParts[1]}`;
      auth = { userId: colonParts[2], password: colonParts[3] };
    }
  }

  const [proxyHost, proxyPortStr] = hostPort.split(":");
  const proxyPort = Number(proxyPortStr) || 1080;

  return function connectViaProxy(client) {
    if (protocol.startsWith("socks")) {
      const socksType = protocol === "socks4" ? 4 : 5;
      const socksOptions = {
        proxy: {
          host: proxyHost,
          port: proxyPort,
          type: socksType,
          userId: auth?.userId,
          password: auth?.password,
        },
        command: "connect",
        destination: {
          host: targetHost,
          port: targetPort,
        },
        timeout: 6000,
      };

      SocksClient.createConnection(socksOptions, (err, info) => {
        if (err) {
          client.emit("error", new Error(`Proxy bağlantı hatası (${proxyHost}:${proxyPort}): ${err.message}`));
          return;
        }
        client.setSocket(info.socket);
        process.nextTick(() => client.emit("connect"));
      });
    } else {
      // HTTP CONNECT
      const req = http.request({
        host: proxyHost,
        port: proxyPort,
        method: "CONNECT",
        path: `${targetHost}:${targetPort}`,
        headers: auth
          ? {
              "Proxy-Authorization": "Basic " + Buffer.from(`${auth.userId}:${auth.password}`).toString("base64"),
            }
          : {},
        timeout: 6000,
      });

      req.on("connect", (res, socket) => {
        if (res.statusCode === 200) {
          client.setSocket(socket);
          process.nextTick(() => client.emit("connect"));
        } else {
          client.emit("error", new Error(`HTTP Proxy (${proxyHost}:${proxyPort}) durum kodu: ${res.statusCode}`));
          socket.destroy();
        }
      });

      req.on("error", (err) => {
        client.emit("error", new Error(`HTTP Proxy (${proxyHost}:${proxyPort}) hatası: ${err.message}`));
      });

      req.on("timeout", () => {
        req.destroy(new Error(`HTTP Proxy zaman aşımı (${proxyHost}:${proxyPort})`));
      });

      req.end();
    }
  };
}

function spawnSingleBot(config, index, proxyStr) {
  return new Promise((resolve) => {
    if (!isRunning || queueAbort) return resolve(false);

    clearTimersForIndex(index);

    const existing = activeBots.get(index);
    if (existing) {
      try {
        existing.on("error", () => {});
        existing.removeAllListeners();
        existing.quit();
      } catch (_) {}
      activeBots.delete(index);
    }

    const prefix = (config.prefix || "Bot").trim();
    const username = `${prefix}_${index + 1}`;
    const rawVersion = (config.version || "").trim();
    const versionOption = !rawVersion || rawVersion.toLowerCase() === "auto" ? false : rawVersion;
    const targetHost = config.host.trim();
    const targetPort = Number(config.port) || 25565;

    const connectFn = createProxyConnect(proxyStr, targetHost, targetPort);

    const botOptions = {
      host: targetHost,
      port: targetPort,
      username,
      version: versionOption,
      hideErrors: true,
    };

    if (connectFn) {
      botOptions.connect = connectFn;
    }

    let bot;
    try {
      bot = mineflayer.createBot(botOptions);
      pendingBots.add(bot);
      setupAutoAuth(bot, config, index, username);
    } catch (err) {
      io.emit("log", `[${username}] Başlatma hatası: ${err.message}`);
      return resolve(false);
    }

    let isSpawned = false;
    let resolved = false;

    function finish(success) {
      if (!resolved) {
        resolved = true;
        pendingBots.delete(bot);
        resolve(success);
      }
    }

    bot.once("login", () => {
      io.emit("log", `[${username}] giriş yaptı, dünya yükleniyor...`);
    });

    bot.once("spawn", () => {
      isSpawned = true;
      pendingBots.delete(bot);
      activeBots.set(index, bot);
      const viaText = proxyStr ? ` (Proxy: ${proxyStr})` : "";
      io.emit("log", `[${username}] sunucuya başarıyla katıldı!${viaText}`);
      io.emit("status", { running: isRunning, activeCount: activeBots.size });

      setupBotActivity(bot, config, index, username);
      finish(true);
    });

    bot.on("kicked", (reason) => {
      let kickMsg = reason;
      try {
        if (typeof reason === "object") kickMsg = JSON.stringify(reason);
      } catch (_) {}
      io.emit("log", `[${username}] sunucudan atıldı: ${kickMsg}`);
    });

    bot.on("error", (err) => {
      io.emit("log", `[${username}] hata: ${err.message}`);
      if (!isSpawned) {
        try {
          bot.on("error", () => {});
          bot.removeAllListeners();
          bot.quit();
        } catch (_) {}
        activeBots.delete(index);
        finish(false);
      }
    });

    bot.on("end", (reason) => {
      activeBots.delete(index);
      pendingBots.delete(bot);
      io.emit("status", { running: isRunning, activeCount: activeBots.size });
      clearTimersForIndex(index);

      if (!isSpawned) {
        finish(false);
      } else {
        if (isRunning && !queueAbort) {
          io.emit("log", `[${username}] oyundan ayrıldı (${reason || "bağlantı kapandı"}). Yeniden bağlanıyor...`);
          scheduleSingleReconnect(config, index);
        }
      }
    });

    // Safety timeout (14 seconds)
    setTimeout(() => {
      if (!isSpawned && !resolved) {
        try {
          bot.on("error", () => {});
          bot.removeAllListeners();
          bot.quit();
        } catch (_) {}
        activeBots.delete(index);
        finish(false);
      }
    }, 14000);
  });
}

function scheduleSingleReconnect(config, index) {
  if (!isRunning || queueAbort) return;
  const timers = botTimers.get(index) || {};
  if (timers.reconnectTimeout) clearTimeout(timers.reconnectTimeout);

  let proxies = [];
  if (config.proxies && typeof config.proxies === "string") {
    proxies = config.proxies
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !s.startsWith("#"));
  }
  const hasProxies = proxies.length > 0;
  const delay = hasProxies ? 1500 : 4200;

  timers.reconnectTimeout = setTimeout(async () => {
    if (isRunning && !queueAbort && currentConfig) {
      const nextProxy = hasProxies ? proxies[Math.floor(Math.random() * proxies.length)] : null;
      const ok = await spawnSingleBot(currentConfig, index, nextProxy);
      if (!ok && isRunning && !queueAbort) {
        scheduleSingleReconnect(currentConfig, index);
      }
    }
  }, delay);

  botTimers.set(index, timers);
}

async function startBotQueue(config) {
  queueAbort = false;
  const count = Math.min(Math.max(Number(config.count) || 1, 1), 50);

  // Parse proxies
  let proxies = [];
  if (config.proxies && typeof config.proxies === "string") {
    proxies = config.proxies
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !s.startsWith("#"));
  }

  const hasProxies = proxies.length > 0;
  const defaultInterval = hasProxies ? 250 : 500;
  const baseInterval = Math.max(Number(config.spawnIntervalMs) || defaultInterval, 50);

  io.emit("status", { running: true, activeCount: 0 });
  const proxyNotice = hasProxies ? ` (${proxies.length} proxy aktif - Tık Tık Hızlı Giriş ⚡)` : " (Doğrudan bağlantı)";
  io.emit("log", `${count} bot ${baseInterval}ms aralıklarla başlatılıyor${proxyNotice} -> ${config.host.trim()}:${Number(config.port) || 25565}`);

  let proxyIndex = 0;
  const badProxies = new Set();
  const goodProxies = [];

  const getNextProxy = () => {
    if (!hasProxies) return null;
    // Try untried or non-bad proxies first
    for (let step = 0; step < proxies.length; step++) {
      const candidate = proxies[(proxyIndex + step) % proxies.length];
      if (!badProxies.has(candidate)) {
        proxyIndex = (proxyIndex + step + 1) % proxies.length;
        return candidate;
      }
    }
    // If all proxies were marked bad, fall back to any proven good proxy or reset badProxies
    if (goodProxies.length > 0) {
      return goodProxies[Math.floor(Math.random() * goodProxies.length)];
    }
    badProxies.clear();
    const p = proxies[proxyIndex % proxies.length];
    proxyIndex++;
    return p;
  };

  async function connectBotWithRetries(i) {
    if (!isRunning || queueAbort) return;
    const prefix = (config.prefix || "Bot").trim();
    const username = `${prefix}_${i + 1}`;
    let joined = false;
    let attempts = 0;
    const maxAttempts = hasProxies ? 25 : 5;

    while (!joined && isRunning && !queueAbort && attempts < maxAttempts) {
      attempts++;
      // After 3 failed attempts on untested proxies, prefer a proven working proxy if available
      const currentProxy =
        attempts > 3 && goodProxies.length > 0
          ? goodProxies[attempts % goodProxies.length]
          : getNextProxy();

      const attemptInfo = attempts > 1 ? ` (Deneme ${attempts})` : "";
      const proxyLabel = currentProxy ? ` (Proxy: ${currentProxy})` : "";
      io.emit("log", `[${username}] bağlanıyor...${attemptInfo}${proxyLabel}`);

      joined = await spawnSingleBot(config, i, currentProxy);

      if (joined) {
        if (currentProxy && !goodProxies.includes(currentProxy)) {
          goodProxies.push(currentProxy);
        }
      } else if (isRunning && !queueAbort) {
        if (hasProxies) {
          if (currentProxy) badProxies.add(currentProxy);
          io.emit("log", `[${username}] Proxy yanıt vermedi, sonraki proxy deneniyor...`);
          await new Promise((r) => setTimeout(r, 150));
        } else {
          io.emit("log", `[${username}] IP giriş sınırı algılandı, 4.2 sn beklenip tekrar deneniyor...`);
          await new Promise((r) => setTimeout(r, 4200));
        }
      }
    }
  }

  if (hasProxies) {
    // Worker pool of max 6 concurrent connecting bots so Render CPU/network doesn't choke
    const concurrency = Math.min(6, count);
    let nextBotIndex = 0;

    async function worker(workerId) {
      if (workerId > 0) {
        await new Promise((r) => setTimeout(r, workerId * Math.min(baseInterval, 300)));
      }
      while (isRunning && !queueAbort) {
        const idx = nextBotIndex++;
        if (idx >= count) break;
        await connectBotWithRetries(idx);
        if (isRunning && !queueAbort) {
          await new Promise((r) => setTimeout(r, baseInterval));
        }
      }
    }

    await Promise.all(Array.from({ length: concurrency }, (_, w) => worker(w)));
  } else {
    // Sequential launch for direct single-IP connection
    for (let i = 0; i < count; i++) {
      if (!isRunning || queueAbort) break;
      await connectBotWithRetries(i);
      if (isRunning && !queueAbort && i < count - 1) {
        await new Promise((r) => setTimeout(r, baseInterval));
      }
    }
  }

  if (isRunning && !queueAbort) {
    io.emit("log", `Tüm botların bağlantı süreci tamamlandı! Oyundaki aktif bot: ${activeBots.size}/${count}`);
  }
}

io.on("connection", (socket) => {
  socket.emit("log", "Kontrol paneline bağlanıldı.");
  socket.emit("status", { running: isRunning, activeCount: activeBots.size });

  socket.on("start_bots", (config) => {
    stopAllBots();

    if (!config || !config.host || !config.host.trim()) {
      socket.emit("log", "Hata: Geçerli bir sunucu IP/adresi girilmelidir.");
      return;
    }

    isRunning = true;
    queueAbort = false;
    currentConfig = { ...config };

    startBotQueue(currentConfig);
  });

  socket.on("stop_bots", () => {
    stopAllBots();
    io.emit("status", { running: false, activeCount: 0 });
    io.emit("log", "Tüm botlar durduruldu ve zamanlayıcılar temizlendi.");
  });
});

server.listen(PORT, () => {
  console.log(`Sunucu ${PORT} portunda çalışıyor.`);
});
