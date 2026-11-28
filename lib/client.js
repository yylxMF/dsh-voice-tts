/**
 * dsh-voice —— 浏览器侧半身（客户端插件）
 *
 * 干三件事：
 *   1. 抄近道：盯住聊天区里"已经说完"的那一段回复，交给引擎念出来（不用宿主转发消息，读的就是你屏幕上看到的字）。
 *   2. 出声：优先用浏览器自带的 Web Speech；不可用时退回宿主 SAPI 合成（/dsh-voice/api/tts）。
 *   3. 开关：右下角一颗悬浮按钮 + 设置 → 语音播报（音色、语速、音量、停顿阈值都在那儿）。
 *
 * 两个坑写在前面：
 *   - 浏览器音色列表是异步的：speechSynthesis.getVoices() 第一次常常是空数组，
 *     要监听 voiceschanged 再取，否则"明明有音色却说没有"。
 *   - 自动播放策略：没有用户手势时 audio.play() / speak() 可能被拒。
 *     用户在页面里打过字、点过按钮就放行了；真被拒就退回另一条引擎，并把原因写进状态文件。
 */
window.__ModuleLoader__.load({
  id: "dsh-voice-tts",
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const React = require("react");
    const { createElement: h, useCallback, useEffect, useMemo, useRef, useState } = React;

    const CLIENT_VERSION = "0.7.2";
    // 同一页面里可能加载多份 bundle（热重载/新旧 id 并存），记一下自己是第几份。
    const INSTANCE = (window.__dshVoiceInstances = (window.__dshVoiceInstances || 0) + 1);
    const API = "/dsh-voice/api";
    const CFG_KEY = "dsh-voice/config@1";


    // 桌面壳把页面挂在 dsh-app:// 上，跟宿主 http://127.0.0.1:<port> 不是一个 origin：
    // 壳可能把同源请求代理给宿主，也可能要你走 __DSH_TRANSPORT__.streamBaseUrl。
    // 这里不猜——按"先同源、再显式 origin"的顺序试，哪个通就记哪个。
    let preferredBase = null;

    function transportBase() {
      try {
        const transport = window.__DSH_TRANSPORT__;
        if (transport && typeof transport.streamBaseUrl === "string" && transport.streamBaseUrl) {
          return transport.streamBaseUrl.replace(/\/+$/, "");
        }
      } catch { /* 普通浏览器没有 transport */ }
      return "";
    }

    function baseCandidates() {
      const list = [];
      if (preferredBase !== null) list.push(preferredBase);
      list.push("");            // 同源：桌面壳通常把 /api 代理给宿主
      const base = transportBase();
      if (base) list.push(base); // 宿主的 http origin（跨源，可能被 CORS 挡）
      return Array.from(new Set(list));
    }

    /** 调宿主接口：挨个试候选 base，4xx 说明"这个 base 不对"就换下一个。 */
    async function apiFetch(path, init) {
      let lastError = null;
      for (const base of baseCandidates()) {
        const url = base ? base + path : path;
        try {
          const response = await window.fetch(url, init);
          if (response.status === 404 || response.status === 401 || response.status === 403) {
            lastError = new Error(`${url} → HTTP ${response.status}`);
            continue;
          }
          preferredBase = base;
          return response;
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError || new Error("连不上宿主");
    }

    // ── 配置 ───────────────────────────────────────────────────────────────
    const DEFAULTS = {
      enabled: true,
      engine: "auto",       // auto | browser | sapi
      voiceURI: "",         // 浏览器音色
      hostVoice: "",        // SAPI 音色
      rate: 1,
      pitch: 1,
      volume: 1,
      settleMs: 1200,
      maxChars: 220,

      skipCode: true,
      selection: true,
      clickRead: true,

      greeted: false,
      greetedOk: false,
    };

    function loadConfig() {
      try {
        const raw = window.localStorage.getItem(CFG_KEY);
        if (!raw) return { ...DEFAULTS };
        const parsed = JSON.parse(raw);
        const merged = { ...DEFAULTS, ...(parsed && typeof parsed === "object" ? parsed : {}) };
        if (merged.engine === "host") merged.engine = "sapi"; // 老配置里的叫法
        if (merged.engine === "local" || merged.engine === "edge") merged.engine = "auto"; // 已下线
        return merged;
      } catch { return { ...DEFAULTS }; }
    }

    let cfg = loadConfig();
    const cfgListeners = new Set();

    function updateConfig(patch) {
      const wasEnabled = cfg.enabled;
      cfg = { ...cfg, ...patch };
      try { window.localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch { /* 隐私模式下写不进去，无妨 */ }
      for (const fn of cfgListeners) { try { fn(cfg); } catch { /* 单个订阅者崩了不连坐 */ } }
      // 开关状态变化统一在这里收口：谁改的都要停/起。
      if (wasEnabled !== cfg.enabled) {
        try {
          if (cfg.enabled) { watch.initializing = true; watch.turns.clear(); startWatching(1500); }
          else { stopAll(); stopWatching(); }
        } catch { /* 还没初始化完 */ }
      }
    }

    function subscribeConfig(fn) {
      cfgListeners.add(fn);
      return () => { cfgListeners.delete(fn); };
    }

    // ── 文本 ───────────────────────────────────────────────────────────────
    const SKIP_ALWAYS = [
      "[data-step-process]", "[data-turn-process]", "[data-turn-tail]", "[data-turn-trigger]",
      "[data-chat-running]", "[data-slot-error]", "button", "svg", "style", "script", "noscript", "template",
    ];
    // 只跳过"整块代码"（<pre>）。行内 code（句子里的 `className` 这种）要念，
    // 否则一句话会被读成断句。kbd/samp 同理，算正文。
    const SKIP_CODE = ["pre"];

    /** 把一个节点里的可见文字抠出来，跳过思考/工具过程/按钮/（可选）代码块。 */
    function collectText(root, skipCode, doc) {
      const document_ = doc || window.document;
      const skip = skipCode ? SKIP_ALWAYS.concat(SKIP_CODE) : SKIP_ALWAYS;
      let out = "";
      const walker = document_.createTreeWalker(root, 4 /* SHOW_TEXT */);
      let node = walker.nextNode();
      while (node) {
        const value = node.nodeValue;
        if (value && value.trim()) {
          let el = node.parentElement;
          let skipped = false;
          while (el) {
            for (const sel of skip) {
              let hit = false;
              try { hit = typeof el.matches === "function" && el.matches(sel); } catch { hit = false; }
              if (!hit && el.hidden === true) hit = true;                                  // 折叠隐藏的思考/过程
              if (!hit && el.getAttribute && el.getAttribute("aria-hidden") === "true") hit = true;
              if (hit) { skipped = true; break; }
            }
            if (skipped || el === root) break;
            el = el.parentElement;
          }
          if (!skipped) out += value + " ";
        }
        node = walker.nextNode();
      }
      return out;
    }

    /**
     * 把一段消息按"块"抠出来：每个 <p>/<li>/<h*>/<blockquote>/<pre>（或整块 div）算一段。
     * 返回 [{ el, text, start, end }]，start/end 是在"拼接全文"里的字符区间——
     * 有了它，念到第几个字就能查到该给哪个 DOM 元素画下划线。
     */
    const BLOCK_SELECTOR = "p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, td, th, dt, dd, div";

    function blocksOf(root, skipCode) {
      if (!root) return { text: "", blocks: [] };
      let nodes = [];
      try { nodes = Array.from(root.querySelectorAll(BLOCK_SELECTOR)); } catch { nodes = []; }
      // 没有任何块级元素（纯文本、或者结构没认出来）→ 整块当一段
      if (!nodes.length) {
        const text = cleanText(collectText(root, skipCode));
        return text ? { text, blocks: [{ el: root, start: 0, end: text.length }] } : { text: "", blocks: [] };
      }
      // 只保留最内层：嵌套的 p/li 不要重复算（比如 li 里的 p）
      nodes = nodes.filter((el) => !nodes.some((other) => other !== el && el.contains(other)));
      const blocks = [];
      const parts = [];
      let cursor = 0;
      for (const el of nodes) {
        // <pre> 整块代码直接跳过（行内 <code> 在段落里，照念）
        if (skipCode) {
          const tag = String(el.tagName || "").toLowerCase();
          if (SKIP_CODE.includes(tag)) continue;
        }
        const text = cleanText(collectText(el, skipCode));
        if (!text) continue;
        blocks.push({ el, start: cursor, end: cursor + text.length });
        parts.push(text);
        cursor += text.length + 1; // 块之间用 \n 连接
      }
      return { text: parts.join("\n"), blocks };
    }

    /** 去掉 markdown 噪声——念出来的应该是人话，不是语法。 */
    function cleanText(raw) {
      return String(raw || "")
        .replace(/\r/g, "")
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/`([^`]*)`/g, "$1")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/^\s{0,3}#{1,6}\s+/gm, "")
        .replace(/^\s{0,3}[-*+]\s+/gm, "")
        .replace(/^\s{0,3}\d+[.)]\s+/gm, "")
        .replace(/\*\*([^*]*)\*\*/g, "$1")
        .replace(/[*_~]{1,3}/g, "")
        .replace(/^\s*\|.*\|\s*$/gm, " ")
        .replace(/[ \t\u00a0]+/g, " ")
        .replace(/ *\n */g, "\n")
        .replace(/\n{2,}/g, "\n")
        .trim();
    }

    /** 不再截断：要念就念全。保留这个函数只是让调用点读起来清楚。 */
    function clipForSpeech(text) {
      return String(text || "");
    }

    /** 切句：一段一段念，第一句尽快出声，长句也不会卡住整段。 */
    function splitSpeech(text, maxChars) {
      const limit = Math.max(40, Math.min(600, Number(maxChars) || 220));
      const parts = [];
      for (const para of String(text || "").split(/\n+/)) {
        const line = para.trim();
        if (!line) continue;
        const sentences = line.match(/[^。！？!?；;…\.]+[。！？!?；;…\.]*/g) || [line];
        let buffer = "";
        for (const sentence of sentences) {
          const piece = sentence.trim();
          if (!piece) continue;
          if (buffer && buffer.length + piece.length > limit) { parts.push(buffer.trim()); buffer = ""; }
          buffer += piece;
          while (buffer.length > limit) { parts.push(buffer.slice(0, limit).trim()); buffer = buffer.slice(limit); }
        }
        if (buffer.trim()) parts.push(buffer.trim());
      }
      return parts.filter(Boolean);
    }

    // ── 引擎 ───────────────────────────────────────────────────────────────
    const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

    function synth() {
      try { return window.speechSynthesis || null; } catch { return null; }
    }

    function browserVoices() {
      const api = synth();
      if (!api) return [];
      try { return Array.from(api.getVoices() || []); } catch { return []; }
    }

    function pickBrowserVoice(voices) {
      if (!voices.length) return null;
      const wanted = cfg.voiceURI;
      if (wanted) {
        const exact = voices.find((v) => v.voiceURI === wanted || v.name === wanted);
        if (exact) return exact;
      }
      const chinese = voices.filter((v) => /^zh/i.test(v.lang || "") || /Chinese|Huihui|Xiaoxiao|Yaoyao|Kangkang|Tingting/i.test(v.name || ""));
      return chinese[0] || voices.find((v) => /^en/i.test(v.lang || "")) || voices[0];
    }

    const audio = {
      queue: [], running: false, cancelCurrent: null, stopFlag: false, currentPlayer: null,
      paused: false,
      // 暂停位置：queue[0] 这一段已经念到第几个字（绝对下标）
      resumeFrom: 0,
      // 念过的段落（「上一段」回退用）
      history: [],
      // 手动跳段标记：pump 拿到它就不要把队首出队（队列已由跳段逻辑排好）
      manualSkip: false,
    };
    // 当前这一段念到哪了：progress.base 是这段的起始下标，progress.char 是段内偏移
    const progress = { base: 0, char: 0 };
    const speechListeners = new Set();
    let speaking = false;
    const errors = [];

    function setSpeaking(next) {
      speaking = next;
      for (const fn of speechListeners) { try { fn(next); } catch { /* 视图崩了不影响出声 */ } }
      try { paintRowActions(); } catch { /* 还没插按钮 */ }
      // 出声时把浮窗真实状态报上去：远端能看出"没建 / 建了但没显示 / 显示了但不在视口"
      noteBar(next ? "speak" : "idle");
    }

    function subscribeSpeaking(fn) {
      speechListeners.add(fn);
      return () => { speechListeners.delete(fn); };
    }

    // 「暂停」和「停止」是两件事：暂停保留队列位置，再点接着念；停止清空一切。
    let paused = false;
    const pausedListeners = new Set();

    function setPaused(next) {
      paused = next;
      for (const fn of pausedListeners) { try { fn(next); } catch { /* 同上 */ } }
      try { paintRowActions(); } catch { /* 还没插按钮 */ }
    }

    function subscribePaused(fn) {
      pausedListeners.add(fn);
      return () => { pausedListeners.delete(fn); };
    }

    function noteError(where, error) {
      const message = `${where}: ${String((error && error.message) || error || "unknown")}`;
      errors.push(message);
      if (errors.length > 8) errors.shift();
      report({ lastError: message }, true);
    }

    function speakBrowser(text) {
      return new Promise((resolve, reject) => {
        const api = synth();
        if (!api) { reject(new Error("这个环境没有 speechSynthesis")); return; }
        const utterance = new window.SpeechSynthesisUtterance(text);
        const voice = pickBrowserVoice(browserVoices());
        if (voice) {
          utterance.voice = voice;
          if (voice.lang) utterance.lang = voice.lang;
        }
        utterance.rate = clamp(Number(cfg.rate) || 1, 0.5, 5);
        utterance.pitch = clamp(Number(cfg.pitch) || 1, 0.5, 2);
        utterance.volume = clamp(Number(cfg.volume) || 1, 0, 1);
        let settled = false;
        let guard = 0;
        const done = (error) => {
          if (settled) return;
          settled = true;
          if (guard) { try { window.clearTimeout(guard); } catch { /* 没有 clearTimeout 也无妨 */ } }
          if (error) reject(error); else resolve();
        };
        // 同宿主播放：onend 不来也不能让队列永远停在这儿。
        guard = window.setTimeout(() => done(null), Math.min(180000, 20000 + text.length * 150));
        // 记录念到第几个字：暂停后从这里接着念。
        utterance.onboundary = (event) => {
          if (event && typeof event.charIndex === "number" && event.charIndex >= 0) progress.char = event.charIndex;
        };
        utterance.onend = () => done(null);
        utterance.onerror = (event) => done(new Error((event && event.error) || "浏览器合成失败"));
        audio.cancelCurrent = () => {
          try { utterance.onend = null; utterance.onerror = null; api.cancel(); } catch { /* 取消失败就算了 */ }
          done(null);
        };
        try { api.speak(utterance); } catch (error) { done(error); }
      });
    }

    /** 把一段音频（WAV Blob）放出来。 */
    function playBlob(blob, text) {
      const url = window.URL.createObjectURL(blob);
      return new Promise((resolve, reject) => {
        const player = new window.Audio(url);
        player.volume = clamp(Number(cfg.volume) || 1, 0, 1);
        let settled = false;
        let guard = 0;
        const finish = (error) => {
          if (settled) return;
          settled = true;
          if (guard) { try { window.clearTimeout(guard); } catch { /* 没有 clearTimeout 也无妨 */ } }
          try { window.URL.revokeObjectURL(url); } catch { /* 已回收 */ }
          if (audio.currentPlayer === player) audio.currentPlayer = null;
          if (error) reject(error); else resolve();
        };
        // 看门狗：onended 万一不来（设备被抢、解码卡住），别把整条队列永久卡死。
        guard = window.setTimeout(() => finish(null), Math.min(180000, 20000 + text.length * 150));
        audio.cancelCurrent = () => { try { player.pause(); } catch { /* 已停 */ } finish(null); };
        audio.currentPlayer = player;
        // 宿主音色是整段 WAV：按播放进度估算念到第几个字（字数≈时长比例）
        player.ontimeupdate = () => {
          try {
            const duration = player.duration;
            if (!duration || !text.length) return;
            const ratio = Math.max(0, Math.min(1, player.currentTime / duration));
            progress.char = Math.floor(ratio * text.length);
          } catch { /* 有些播放器读不到 duration */ }
        };
        player.onended = () => finish(null);
        player.onerror = () => finish(new Error("音频播放失败"));
        const played = player.play();
        if (played && typeof played.catch === "function") played.catch((error) => finish(error));
      });
    }

    async function speakHost(text) {
      const response = await apiFetch(API + "/tts", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text,
          voice: cfg.hostVoice || "",
          // SAPI 的 Rate 是 -10..10，按 5× 线性铺开
          rate: Math.round((clamp(Number(cfg.rate) || 1, 0.5, 5) - 1) * 2.5),
          volume: Math.round(clamp(Number(cfg.volume) || 1, 0, 1) * 100),
        }),
      });
      if (!response.ok) {
        let detail = "";
        try { detail = await response.text(); } catch { /* 读不到就只报状态码 */ }
        throw new Error(`宿主合成失败 ${response.status} ${detail.slice(0, 240)}`);
      }
      return playBlob(await response.blob(), text);
    }

    /** 一段文字切成多长再送去合成。 */
    function segmentSize() {
      return Math.max(40, Number(cfg.maxChars) || 220);
    }

    async function speakChunk(text) {
      const mode = cfg.engine;
      if (mode === "browser") return speakBrowser(text);
      if (mode === "sapi") return speakHost(text);
      // auto：浏览器有音色就先念（快、可控），失败退回本机 SAPI
      if (browserVoices().length) {
        try {
          trace("speak via browser");
          await speakBrowser(text);
          if (!cfg.greetedOk) updateConfig({ greetedOk: true });
          return;
        } catch (error) {
          noteError("browser", error);
          return speakHost(text);
        }
      }
      try {
        trace("speak via sapi");
        const result = await speakHost(text);
        if (!cfg.greetedOk) updateConfig({ greetedOk: true });
        return result;
      } catch (error) {
        noteError("sapi", error);
        return speakBrowser(text);
      }
    }
    async function pump() {
      if (audio.running) return;
      audio.running = true;
      setSpeaking(true);
      try {
        while (audio.queue.length && !audio.stopFlag && !audio.paused) {
          // 先看队首、不急着删：暂停时这一段要留在队首，恢复后从"念到的那个字"接着念。
          const item = audio.queue[0];
          // 每一段真正开念前确认"我在说话"：中途被 stopAll 关掉后旧循环还在跑，
          // 这时 speaking 是 false，浮窗就会一直藏着（点击后"没反应"就是这么来的）。
          if (!speaking) setSpeaking(true);
          const chunk = typeof item === "string" ? item : String(item.text || "");
          const from = Math.max(0, Math.min(chunk.length, Number(audio.resumeFrom) || 0));
          const text = from > 0 ? chunk.slice(from) : chunk;
          audio.resumeFrom = 0;
          progress.base = from;
          progress.char = 0;
          if (typeof item === "object" && item) highlightAt(item, from);
          try { await speakChunk(text); } catch (error) { noteError("speak", error); }
          // 上/下一段：队列已经被调用方重新排好，这里不要再出队
          if (audio.manualSkip) { audio.manualSkip = false; continue; }
          if (audio.paused) break;
          // 关键：只把"我刚念的那一段"出队。
          // 念的途中用户又点了别的段落 → stopAll 清空队列 + enqueue 排进新内容，
          // 此时队首已经不是 item 了；无脑 shift 会把新内容的第一段吃掉（短段落直接被吃光，等于没念）。
          if (audio.queue[0] !== item) continue;
          // 念完的进历史，供「上一段」回退
          if (typeof item === "object" && item) {
            audio.history.push(item);
            if (audio.history.length > 50) audio.history.shift();
          }
          audio.queue.shift();
          // 每念完一段就刷新浮窗：不暂停也能马上点「上一段」
          try { syncBar(); } catch { /* 浮窗没建好也不影响出声 */ }
        }
      } finally {
        audio.running = false;
        audio.stopFlag = false;
        audio.cancelCurrent = null;
        setSpeaking(false);
        if (!audio.queue.length) clearHighlight();
        // 暂停解除但循环已经退出（取消是异步的）→ 再踢一脚，别让队列卡住。
        if (!audio.paused && audio.queue.length) window.setTimeout(() => pump(), 50);
      }
    }

    /** 中断当前这一段，让 pump 接着往下走（队列由调用方重排）。 */
    function interruptCurrent() {
      // 只有在跑的循环才需要"别出队"标记；没在跑就正常从队首开始
      if (audio.running) audio.manualSkip = true;
      audio.resumeFrom = 0;
      const cancel = audio.cancelCurrent;
      audio.cancelCurrent = null;
      try { cancel && cancel(); } catch { /* 已经停了 */ }
      try { synth() && synth().cancel(); } catch { /* 同上 */ }
    }

    // ── 前后跳转：按"整篇对话的段落序列"走，不限于已念过的内容 ──────────────
    const nav = { step: null, text: "", blocks: [], index: -1 };

    function chatSteps() {
      try {
        return Array.from(window.document.querySelectorAll('[data-chat-flow-kind="assistant-step"][data-chat-turn]'));
      } catch { return []; }
    }

    /**
     * 按"轮次"整理：一轮里有思考、工具调用、最终答复好几个 step，
     * 跳转只认这一轮**最后一条能念的 step**（也就是最终答复），
     * 否则按方向键会掉进"执行命令 / 思考"那些折叠块里。
     */
    function chatTurns() {
      const byTurn = new Map();
      for (const step of chatSteps()) {
        const turn = Number(step.getAttribute("data-chat-turn"));
        if (!Number.isFinite(turn)) continue;
        const list = byTurn.get(turn) || [];
        list.push(step);
        byTurn.set(turn, list);
      }
      const out = new Map();
      for (const [turn, steps] of byTurn) {
        for (let i = steps.length - 1; i >= 0; i--) {
          const parsed = blocksOf(steps[i], cfg.skipCode);
          if (parsed.text && parsed.blocks.length) { out.set(turn, steps[i]); break; }
        }
      }
      return out;
    }

    function turnOf(stepEl) {
      try {
        const turn = Number(stepEl && stepEl.getAttribute ? stepEl.getAttribute("data-chat-turn") : NaN);
        return Number.isFinite(turn) ? turn : null;
      } catch { return null; }
    }

    /** 记下"现在念的是哪条回复、从第几段开始"，跳转时据此前后移动。 */
    function setNav(stepEl, text, blocks, index) {
      nav.step = stepEl || null;
      nav.text = String(text || "");
      nav.blocks = Array.isArray(blocks) ? blocks : [];
      nav.index = Number.isInteger(index) ? index : -1;
    }

    /** 当前念到第几段：优先用高亮元素反查，其次用开始时的下标。 */
    function currentBlockIndex() {
      if (readingEl && nav.blocks.length) {
        for (let i = 0; i < nav.blocks.length; i++) {
          if (nav.blocks[i].el === readingEl) return i;
        }
      }
      return nav.index;
    }

    /** 从某条回复的第 index 段开始念。 */
    function speakStepFrom(stepEl, parsed, index) {
      const block = parsed.blocks[index];
      if (!block) return false;
      setNav(stepEl, parsed.text, parsed.blocks, index);
      return speakFrom(parsed.text, parsed.blocks, block.start);
    }

    function speakWholeStep(stepEl, atLast) {
      const parsed = blocksOf(stepEl, cfg.skipCode);
      if (!parsed.text || !parsed.blocks.length) return false;
      return speakStepFrom(stepEl, parsed, atLast ? parsed.blocks.length - 1 : 0);
    }

    /** 下一段：本段后面还有就往后一段；到末尾就进下一条回复。 */
    function skipNext() {
      const index = currentBlockIndex();
      if (nav.blocks.length && index >= 0 && index < nav.blocks.length - 1) {
        speakStepFrom(nav.step, { text: nav.text, blocks: nav.blocks }, index + 1);
        syncBar();
        return "block";
      }
      const steps = chatSteps();
      const at = nav.step ? steps.indexOf(nav.step) : -1;
      if (at < 0) {
        // 没有锚点（例如念的是选中的一段）：从最后一条回复开头接上
        for (let i = steps.length - 1; i >= 0; i--) {
          if (speakWholeStep(steps[i], false)) { syncBar(); return "step"; }
        }
        syncBar();
        return "none";
      }
      // 按轮次往后走：下一轮的最终答复，而不是本轮的下一个 step（思考/工具）
      const turns = chatTurns();
      const current = turnOf(nav.step);
      const after = Array.from(turns.keys()).filter((turn) => current === null || turn > current).sort((a, b) => a - b);
      for (const turn of after) {
        if (speakWholeStep(turns.get(turn), false)) { syncBar(); return "turn"; }
      }
      syncBar();
      return "none";
    }

    /** 上一段：往回到前一段；到开头就进上一条回复的最后一段。 */
    function skipPrev() {
      const index = currentBlockIndex();
      if (nav.blocks.length && index > 0) {
        speakStepFrom(nav.step, { text: nav.text, blocks: nav.blocks }, index - 1);
        syncBar();
        return "block";
      }
      const steps = chatSteps();
      const at = nav.step ? steps.indexOf(nav.step) : -1;
      if (at < 0) {
        for (let i = steps.length - 1; i >= 0; i--) {
          if (speakWholeStep(steps[i], true)) { syncBar(); return "step"; }
        }
        if (nav.blocks.length) {
          speakStepFrom(nav.step, { text: nav.text, blocks: nav.blocks }, 0);
          syncBar();
          return "block";
        }
        syncBar();
        return "none";
      }
      // 按轮次往前退：上一轮的最终答复，而不是本轮的思考/工具步骤
      const turns = chatTurns();
      const current = turnOf(nav.step);
      const before = Array.from(turns.keys()).filter((turn) => current === null || turn < current).sort((a, b) => b - a);
      for (const turn of before) {
        if (speakWholeStep(turns.get(turn), true)) { syncBar(); return "turn"; }
      }
      if (nav.blocks.length) {
        // 前面没有别的回复了：至少回到本条开头
        speakStepFrom(nav.step, { text: nav.text, blocks: nav.blocks }, 0);
        syncBar();
        return "block";
      }
      syncBar();
      return "none";
    }

    /** 暂停：掐掉当前播放，记住念到第几个字，这一条留在队首。 */
    function pauseAll() {
      if (paused) return;
      if (!audio.running && !audio.queue.length) return;
      audio.resumeFrom = (progress.base || 0) + (progress.char || 0);
      audio.paused = true;
      setPaused(true);
      const cancel = audio.cancelCurrent;
      audio.cancelCurrent = null;
      try { cancel && cancel(); } catch { /* 取消失败不阻塞 */ }
      try { synth() && synth().cancel(); } catch { /* 同上 */ }
      setSpeaking(false);
    }

    /** 继续：从队首那一段接着念。 */
    function resumeAll() {
      if (!paused) return;
      audio.paused = false;
      setPaused(false);
      if (audio.running) { window.setTimeout(() => { if (!audio.paused) pump(); }, 60); return; }
      pump();
    }

    // ── 朗读高亮：念到哪个块，就给哪个块画下划线 ──────────────────────────
    let readingEl = null;

    // 行内小方框（code/kbd/samp）自带底色，段落的下划线到它们身上会被盖住，
    // 所以给它们自己也加一道线，保证方框里的字下面也有横线。
    const INLINE_MARK = "dshv-reading-inline";

    function markInline(el, on) {
      try {
        const nodes = el && el.querySelectorAll ? el.querySelectorAll("code, kbd, samp") : [];
        for (const node of nodes) {
          if (!node || !node.classList) continue;
          if (on) node.classList.add(INLINE_MARK);
          else node.classList.remove(INLINE_MARK);
        }
      } catch { /* 标不上不影响出声 */ }
    }

    function clearHighlight() {
      // 全量扫一遍：万一 React 换掉了节点，之前那个已经不在树上，只按变量清会漏
      try {
        for (const node of window.document.querySelectorAll(".dshv-reading")) node.classList.remove("dshv-reading");
        for (const node of window.document.querySelectorAll(".dshv-reading-inline")) node.classList.remove("dshv-reading-inline");
      } catch { /* 查询失败就不清 */ }
      readingEl = null;
    }

    function highlight(el) {
      if (!el || el === readingEl) return;
      // 兜底：容器元素（里面还有段落）绝不加高亮——否则整条消息的文字都会被划线
      try {
        if (el.querySelector && el.querySelector("p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, td")) return;
      } catch { /* 查不了就照加 */ }
      clearHighlight();
      try {
        el.classList.add("dshv-reading");
        markInline(el, true);
        readingEl = el;
      } catch { readingEl = null; }
    }

    /**
     * React 会重渲染消息节点：要么把 className 覆盖掉（线没了），
     * 要么干脆换一个新节点（旧节点脱离文档）。这里定期把线补回去。
     */
    function keepHighlight() {
      if (!readingEl) return;
      if (!isActive()) return;
      try {
        const connected = (typeof readingEl.isConnected === "boolean") ? readingEl.isConnected : true;
        if (!connected) {
          // 节点被换掉了：按"当前这一段"的文本在同一条回复里重新找
          const index = currentBlockIndex();
          const target = index >= 0 && nav.blocks[index] ? nav.blocks[index] : null;
          if (!target) { readingEl = null; return; }
          let found = null;
          for (const step of chatSteps()) {
            const parsed = blocksOf(step, cfg.skipCode);
            for (const block of parsed.blocks) {
              if (block.text === target.text) { found = block.el; break; }
            }
            if (found) break;
          }
          if (!found) { readingEl = null; return; }
          readingEl = found;
        }
        if (readingEl && readingEl.classList && !readingEl.classList.contains("dshv-reading")) {
          readingEl.classList.add("dshv-reading");
          markInline(readingEl, true);
        }
      } catch { /* 补线失败不影响出声 */ }
    }

    /** 按"这段文字在原文里的绝对下标"找出所属的块，并给它加下划线。 */
    function highlightAt(item, from) {
      const blocks = item && item.blocks;
      if (!blocks || !blocks.length) return;
      const abs = (Number(item.at) || 0) + (Number(from) || 0);
      let hit = blocks[0];
      for (const block of blocks) {
        if (abs >= block.start && abs < block.end) { hit = block; break; }
        if (abs >= block.end) hit = block;
      }
      highlight(hit.el);
    }

    function enqueue(text, blocks, base, startOffset) {
      // 有块列表时不要再洗一遍文本：块的下标是按"洗过之后的拼接文本"算的，再洗会错位
      const full = blocks ? String(text || "") : cleanText(text);
      const chunks = splitSpeech(full, segmentSize());
      trace(`enqueue ${chunks.length} 段 / ${String(text || "").length} 字`);
      if (!chunks.length) return;
      // 每一段都记住"它在原文里的起始下标"，念到它时才知道该高亮哪一块
      const items = [];
      let cursor = 0;
      for (const chunk of chunks) {
        let at = full.indexOf(chunk, cursor);
        if (at < 0) at = full.indexOf(chunk);
        if (at < 0) at = cursor;
        cursor = at + chunk.length;
        items.push({ text: chunk, at: (Number(base) || 0) + at, blocks: blocks || null });
      }
      // 从中间某一段开始念：丢掉它前面的，切掉它内部的偏移
      const from = Math.max(0, Number(startOffset) || 0);
      const queue = [];
      if (from > 0) {
        for (const item of items) {
          if (item.at + item.text.length <= from) continue;
          if (item.at < from) {
            const cut = from - item.at;
            queue.push({ text: item.text.slice(cut), at: from, blocks: item.blocks });
          } else {
            queue.push(item);
          }
        }
      } else {
        queue.push(...items);
      }
      if (!queue.length) return;
      // 上一次"停止"留下的刹车必须在新的内容进来时松开，否则队列永远不动（静默失效）。
      audio.stopFlag = false;
      audio.queue.push(...queue);
      pump();
    }

    /** 手动点「念这条 / 念这段」：先掐掉正在念的，再念这一条。 */
    function speakNow(text, blocks, stepEl, index) {
      const value = String(text || "").trim();
      if (!value) return;
      stopAll();
      if (Array.isArray(blocks) && blocks.length) {
        const start = Number.isInteger(index) && index >= 0 && index < blocks.length ? index : 0;
        setNav(stepEl || null, value, blocks, start);
        enqueue(value, blocks, 0, blocks[start].start);   // 从第 start 段起念
      } else {
        setNav(null, value, [], -1);
        enqueue(value, blocks);
      }
    }

    /** 从某个块的起点开始念（点段落朗读用）。 */
    function speakFrom(text, blocks, offset) {
      const value = String(text || "");
      const from = Math.max(0, Number(offset) || 0);
      // 先确认"从这儿往后还有字"再停旧的，否则一停一空，浮窗就没了
      if (!value.slice(from).trim()) return false;
      stopAll();
      enqueue(value, blocks, 0, from);
      return true;
    }

    /** 拖音量滑块时，正在放的那段也跟着变（浏览器语音改不了音量，只能下一段生效）。 */
    function applyLiveVolume(value) {
      const player = audio.currentPlayer;
      if (!player) return;
      try { player.volume = clamp(value, 0, 1); } catch { /* 有些播放器只读 */ }
    }

    function stopAll() {
      audio.queue.length = 0;
      audio.history.length = 0;
      audio.manualSkip = false;
      audio.stopFlag = true;
      audio.paused = false;
      audio.resumeFrom = 0;
      progress.base = 0;
      progress.char = 0;
      setPaused(false);
      const cancel = audio.cancelCurrent;
      audio.cancelCurrent = null;
      audio.currentPlayer = null;
      try { cancel && cancel(); } catch { /* 取消失败不阻塞 */ }
      try { synth() && synth().cancel(); } catch { /* 同上 */ }
      clearHighlight();
      setSpeaking(false);
    }

    // ── 摘取"刚说完的那段" ─────────────────────────────────────────────────
    const watch = { timer: null, turns: new Map(), maxTurn: -1, misses: 0, initializing: true, lastText: "", warmUntil: 0 };

    function isRunning() {
      try { return window.document.querySelector("[data-chat-running]") !== null; } catch { return false; }
    }

    /**
     * 只扫最近三轮：一轮里可能有上百个 assistant-step（每个工具调用一步），
     * 全量抠字既慢又没必要——要念的永远是"刚结束的那一轮"。
     * 返回 turn → 该轮最后一个有字的 step 的文本（最终答复通常就是它）。
     */
    function scanTurns() {
      const nodes = window.document.querySelectorAll('[data-chat-flow-kind="assistant-step"][data-chat-turn]');
      const byTurn = new Map();
      for (const node of nodes) {
        const turn = Number(node.getAttribute("data-chat-turn"));
        if (!Number.isFinite(turn)) continue;
        const list = byTurn.get(turn);
        if (list) list.push(node); else byTurn.set(turn, [node]);
      }
      if (!byTurn.size) return new Map();
      const turns = Array.from(byTurn.keys()).sort((a, b) => a - b).slice(-3);
      const groups = new Map();
      for (const turn of turns) {
        const steps = byTurn.get(turn);
        let last = null;
        for (let index = steps.length - 1; index >= 0; index--) {
          const parsed = blocksOf(steps[index], cfg.skipCode);
          if (parsed.text) { last = { text: parsed.text, el: steps[index], blocks: parsed.blocks }; break; }
        }
        if (last) groups.set(turn, last);
      }
      return groups;
    }

    function tick() {
      if (!isActive() || !cfg.enabled) return;
      const groups = scanTurns();
      if (!groups.size) {
        watch.misses++;
        if (watch.misses === 30) report({ domMiss: true });
        return;
      }
      watch.misses = 0;
      const turns = Array.from(groups.keys()).sort((a, b) => a - b);
      const now = Date.now();

      // 预热：页面刚打开那几秒，历史消息还在陆续渲染（markdown 高亮、分页），
      // 文案会一波一波变——这时候一律只当"已念过"，否则一进页面就把旧回复重复念好几遍。
      if (now < watch.warmUntil) return;

      if (watch.initializing) {
        // 打开开关那一刻屏幕上的旧内容不念——只念之后新出现的。
        for (const turn of turns) {
          const text = clipForSpeech(groups.get(turn).text);
          if (text) watch.turns.set(turn, { text, at: now, spoken: text.length });
        }
        watch.maxTurn = turns[turns.length - 1];
        watch.initializing = false;
        return;
      }

      // 换会话：轮次号回头了，清空记忆重新记
      if (turns[turns.length - 1] < watch.maxTurn) {
        watch.turns.clear();
        watch.initializing = true;
        return;
      }
      // 更新 maxTurn 之前先记下上一轮的最大轮次：用来判断"这一轮是不是新长出来的"
      const prevMax = watch.maxTurn;
      watch.maxTurn = Math.max(watch.maxTurn, turns[turns.length - 1]);

      const running = isRunning();
      for (const turn of turns) {
        const entry = groups.get(turn);
        const text = clipForSpeech(entry.text);
        if (!text) continue;
        const state = watch.turns.get(turn);
        if (!state) {
          // 第一次看到这一轮：
          //  - 轮次是刚接在后面的新回复（新文章）→ 从头念
          //  - 否则是"进来之前就有的旧内容"（换工作区/切会话）→ 只登记不念
          // 不能只看 running：生成刚开始那一下 running 可能还没挂上，那会把开头当成"已念"，
          // 表现就是新回复从中间某段开始读。
          const fresh = turn > prevMax && (running || turn === prevMax + 1);
          watch.turns.set(turn, { text, at: now, spoken: fresh ? 0 : text.length });
          continue;
        }
        if (text !== state.text) {
          // 追加（新内容长出来了）→ 保留已念进度；
          // 正在生成时文本会抖（markdown 重排），不能当成"整段被替换"把进度推到末尾；
          // 只有确认不在生成、且不是前缀追加，才算换会话/重置。
          const extended = text.startsWith(state.text);
          state.text = text;
          state.at = now;
          if (!extended && !running) state.spoken = text.length;
          if (state.spoken > text.length) state.spoken = text.length;
          watch.turns.set(turn, state);
          continue;
        }
        if (state.spoken >= text.length) continue;
        if (running) continue;
        if (now - state.at < Math.max(300, Number(cfg.settleMs) || 1200)) continue;
        const delta = text.slice(state.spoken).trim();
        state.spoken = text.length;
        watch.turns.set(turn, state);
        if (delta) {
          watch.lastText = delta;
          setNav(entry.el || null, entry.text, entry.blocks, 0);
          enqueue(delta, entry.blocks, state.spoken - delta.length);
        }
      }

      // 老的轮次记忆留一点就够，别无限长
      if (watch.turns.size > 40) {
        const keepFrom = turns[0] - 5;
        for (const key of Array.from(watch.turns.keys())) if (key < keepFrom) watch.turns.delete(key);
      }
    }

    function startWatching(warmMs) {
      if (watch.timer) return;
      watch.initializing = true;
      watch.turns.clear();
      watch.maxTurn = -1;
      watch.warmUntil = Date.now() + (Number.isFinite(warmMs) ? warmMs : 4000);
      watch.timer = window.setInterval(tick, 400);
      report({ watching: true });
    }

    function stopWatching() {
      if (watch.timer) { window.clearInterval(watch.timer); watch.timer = null; }
    }

    // ── 状态回传（给人排障用，不是给模型看的） ──────────────────────────────
    let lastReportAt = 0;
    const traceLines = [];

    /** 留一串面包屑：出事的时候至少知道走到哪一步了（状态文件里能看见）。 */
    function trace(line) {
      const stamp = new Date().toISOString().slice(11, 19);
      traceLines.push(`${stamp} ${line}`);
      if (traceLines.length > 40) traceLines.shift();
      report({ trace: traceLines.slice() }, true);
    }

    function browserDiag() {
      let voices = [];
      try { voices = browserVoices().map((v) => `${v.name} (${v.lang})`); } catch { voices = []; }
      // DOM 上真实存在的节点种类：选择器写错时，这里就是证据
      let domKinds = [];
      let turns = 0;
      try {
        const kinds = new Set();
        for (const el of window.document.querySelectorAll("[data-chat-flow-kind]")) {
          kinds.add(el.getAttribute("data-chat-flow-kind"));
          if (kinds.size >= 12) break;
        }
        domKinds = Array.from(kinds);
        turns = window.document.querySelectorAll("[data-chat-flow-kind=\"assistant-step\"][data-chat-turn]").length;
      } catch { /* 页面还没渲染 */ }
      return {
        version: CLIENT_VERSION,
        instance: INSTANCE,
        instances: (() => { try { return window.__dshVoiceInstances || 0; } catch { return 0; } })(),
        instances: window.__dshVoiceInstances || 0,
        enabled: cfg.enabled,
        engine: cfg.engine,
        hasSpeechSynthesis: !!synth(),
        voices,
        domKinds,
        assistantSteps: turns,
        rowButtons: rowActionNodes().length,
        rowInserts,
        navIconPatches: navPatches,
        selectionReading: cfg.selection,
        selectionSlot: slotInteraction,
        clickStats,
        barLog,
        instance: INSTANCE,
        instances: (() => { try { return window.__dshVoiceInstances || 0; } catch { return 0; } })(),
        selectionSlotPath: slotPath,
        // 结构探针：消息操作栏挂在哪个 turn 下、那一轮在文档里散着几个 step
        domProbe: (() => {
          try {
            const tail = window.document.querySelector("[data-turn-tail]");
            if (!tail) return { tail: false };
            const steps = stepsForTurn(tail);
            const texts = steps.map((step) => cleanText(collectText(step, cfg.skipCode))).filter(Boolean);
            return {
              tail: true,
              tailTurn: tail.getAttribute("data-turn-tail"),
              steps: steps.length,
              tailClock: !!tail.querySelector('[data-clock="end"]'),
              clockNodes: window.document.querySelectorAll("[data-clock]").length,
              tailButtons: Array.from(tail.querySelectorAll("button")).map((b) => b.getAttribute("aria-label") || b.title || "?").slice(0, 12),
              totalLen: texts.join("\n").length,
              stepLens: texts.map((text) => text.length).slice(-6),
            };
          } catch (error) { return { error: String((error && error.message) || error) }; }
        })(),
        theme: (() => { try { return detectTheme(); } catch { return "unknown"; } })(),
        popoverCss: popoverCssProbe,
        errors: errors.slice(-8),
        href: String(window.location && window.location.href || ""),
        checkedAt: new Date().toISOString(),
      };
    }

    function report(patch, force) {
      const now = Date.now();
      if (!force && now - lastReportAt < 4000) return;
      lastReportAt = now;
      try {
        apiFetch(API + "/status", {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ browser: { ...browserDiag(), ...(patch || {}) } }),
        }).catch(() => { /* 宿主没启路由也无所谓 */ });
      } catch { /* 同上 */ }
    }

    /** 探一次"我到底能不能跟宿主说话"：桌面壳与浏览器的差别全在这儿。 */
    async function probe() {
      const probes = [];
      const base = transportBase();
      for (const candidate of ["", base]) {
        if (candidate === "" && probes.some((p) => p.base === "")) continue;
        const url = (candidate ? candidate : "") + API + "/status";
        const started = Date.now();
        try {
          const response = await window.fetch(url, { credentials: "include", headers: { accept: "application/json" } });
          probes.push({ base: candidate || "same-origin", url, status: response.status, ms: Date.now() - started });
        } catch (error) {
          probes.push({ base: candidate || "same-origin", url, error: String((error && error.message) || error), ms: Date.now() - started });
        }
      }
      let transport = null;
      try {
        const t = window.__DSH_TRANSPORT__;
        if (t && typeof t === "object") transport = { keys: Object.keys(t), streamBaseUrl: typeof t.streamBaseUrl === "string" ? t.streamBaseUrl : null };
      } catch { /* 没有 */ }
      trace(`probe ${JSON.stringify(probes)}`);
      report({ probe: { href: String(window.location && window.location.href || ""), base, transport, probes, preferred: preferredBase } }, true);
    }

    // ── 消息操作栏里的「念这条」按钮（放在分支键后面） ─────────────────────
    const ROW_BTN_CLASS = "dshv-act";
    const ICON_SPEAK = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/></svg>';
    const ICON_STOP = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>';

    let rowSweep = null;
    let heartBeat = null;
    let popover = null;
    let popoverHideTimer = 0;
    let lastRowCount = -1;
    let lastRowWithRow = -1;
    // 只记自己插进去的按钮：页面里可能同时存在多份 bundle，
    // 卸载时按 class 全删会把别人的也删掉，于是按钮反复"出现—消失"。
    const ownButtons = new Set();
    let rowInserts = 0;

    /**
     * 手动点喇叭时念的是「按钮上方那条消息的全文」。
     *
     * 坑：操作栏所在的 `[data-chat-turn]` 容器里**不含正文节点**（实测 stepsInRoot=0），
     * 正文是按 `data-chat-turn=<同一个号>` 散在文档里的兄弟节点。所以不能靠 closest + 子树查询，
     * 得先拿到这一轮的编号，再按编号去全文档捞。
     */
    function turnNumberFor(element) {
      try {
        const tail = element && element.closest ? element.closest("[data-turn-tail]") : null;
        if (tail) {
          const value = Number(tail.getAttribute("data-turn-tail"));
          if (Number.isFinite(value)) return value;
        }
        const host = element && element.closest ? element.closest("[data-chat-turn]") : null;
        if (host) {
          const value = Number(host.getAttribute("data-chat-turn"));
          if (Number.isFinite(value)) return value;
        }
      } catch { /* 结构不认识就走兜底 */ }
      return null;
    }

    function stepsForTurn(element) {
      const turn = turnNumberFor(element);
      if (Number.isFinite(turn)) {
        return Array.from(window.document.querySelectorAll(`[data-chat-flow-kind="assistant-step"][data-chat-turn="${turn}"]`));
      }
      // 没有轮次号：退而求其次，取按钮之前出现的所有 step
      const all = Array.from(window.document.querySelectorAll('[data-chat-flow-kind="assistant-step"]'));
      try {
        const before = all.filter((step) => (step.compareDocumentPosition(element) & 4) !== 0);
        if (before.length) return before;
      } catch { /* compareDocumentPosition 不可用 */ }
      return all;
    }

    /** 按钮正上方那条回复：最后一个有字的 step，带块结构（用于画下划线）。 */
    function turnBlocksFrom(element) {
      const steps = stepsForTurn(element);
      for (let index = steps.length - 1; index >= 0; index--) {
        const parsed = blocksOf(steps[index], cfg.skipCode);
        if (parsed.text) return { text: parsed.text, blocks: parsed.blocks, el: steps[index] };
      }
      return { text: "", blocks: [] };
    }

    function turnTextFrom(element) {
      return turnBlocksFrom(element).text;
    }

    function createRowAction() {
      const button = window.document.createElement("button");
      button.type = "button";
      button.className = ROW_BTN_CLASS;
      button.title = "念全文";
      button.setAttribute("aria-label", "念全文");
      button.innerHTML = ICON_SPEAK;
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (speaking) { stopAll(); return; }
        let where = "none";
        try {
          where = `turn=${turnNumberFor(button)}/steps=${stepsForTurn(button).length}`;
        } catch { where = "err"; }
        const parsed = turnBlocksFrom(button);
        trace(`click ${where} len=${parsed.text.length} blocks=${parsed.blocks.length} head=${JSON.stringify(parsed.text.slice(0, 24))}`);
        if (parsed.text) speakNow(parsed.text, parsed.blocks, parsed.el || null, 0);
      });
      button.addEventListener("mouseenter", () => openPopover(button));
      button.addEventListener("mouseleave", scheduleClosePopover);
      return button;
    }

    /** 自愈式插入：React 重渲染把按钮挤掉也没关系，下一轮扫回来。 */
    function sweepRowActions() {
      if (!isActive()) return;
      const tails = window.document.querySelectorAll("[data-turn-tail]");
      let withRow = 0;
      let skipped = 0;
      let sweepError = "";
      for (const tail of tails) {
        try {
          const row = tail.querySelector('[data-clock="end"]');
          if (!row) continue;
          withRow += 1;
          if (row.querySelector("." + ROW_BTN_CLASS)) { skipped += 1; continue; }
          const button = createRowAction();
          rowInserts += 1;
          ownButtons.add(button);
          const last = row.lastElementChild;
          // 分支键后面 = 用量/时间那个 span 之前
          if (last && last.tagName === "SPAN") row.insertBefore(button, last);
          else row.appendChild(button);
        } catch (error) {
          sweepError = String((error && error.message) || error);
        }
      }
      // 按钮数量变了就报一次（远端排障用：0 说明选择器没命中）
      const count = rowActionNodes().length;
      if (count !== lastRowCount || withRow !== lastRowWithRow) {
        lastRowCount = count;
        lastRowWithRow = withRow;
        report({ rowButtons: count, rowTails: tails.length, rowWithRow: withRow, rowSkipped: skipped, rowInserts, rowError: sweepError }, true);
      }
    }

    function rowActionNodes() {
      return window.document.querySelectorAll("." + ROW_BTN_CLASS);
    }

    function paintRowActions() {
      for (const button of rowActionNodes()) {
        button.innerHTML = speaking ? ICON_STOP : ICON_SPEAK;
        button.title = speaking ? "停止播报" : "念全文";
        button.setAttribute("data-speaking", speaking ? "1" : "0");
      }
    }

    // ── 悬停弹出的小面板：自动播报 / 音量 / 语速 ────────────────────────────
    function scheduleClosePopover() {
      if (popoverHideTimer) window.clearTimeout(popoverHideTimer);
      popoverHideTimer = window.setTimeout(() => { closePopover(); }, 220);
    }

    function closePopover() {
      if (popoverHideTimer) { window.clearTimeout(popoverHideTimer); popoverHideTimer = 0; }
      if (!popover) return;
      popover.style.display = "none";
    }

    function buildPopover() {
      const el = window.document.createElement("div");
      el.className = "dshv-pop";
      el.addEventListener("mouseenter", () => { if (popoverHideTimer) { window.clearTimeout(popoverHideTimer); popoverHideTimer = 0; } });
      el.addEventListener("mouseleave", scheduleClosePopover);
      return el;
    }

    function renderPopover() {
      if (!popover) return;
      popover.textContent = "";
      const title = window.document.createElement("div");
      title.className = "dshv-pop-title";
      title.textContent = "语音播报";
      popover.appendChild(title);

      const switchRow = window.document.createElement("label");
      switchRow.className = "dshv-pop-row";
      const switchText = window.document.createElement("span");
      switchText.textContent = "自动播报新回复";
      const toggle = window.document.createElement("input");
      toggle.type = "checkbox";
      toggle.checked = !!cfg.enabled;
      toggle.addEventListener("change", () => {
        updateConfig({ enabled: toggle.checked });
      });
      switchRow.appendChild(switchText);
      switchRow.appendChild(toggle);
      popover.appendChild(switchRow);

      const slider = (label, min, max, step, value, format, onInput) => {
        const row = window.document.createElement("label");
        row.className = "dshv-pop-row";
        const name = window.document.createElement("span");
        const output = window.document.createElement("span");
        output.className = "dshv-pop-value";
        name.textContent = label;
        output.textContent = format(value);
        const input = window.document.createElement("input");
        input.type = "range";
        input.min = String(min);
        input.max = String(max);
        input.step = String(step);
        input.value = String(value);
        input.className = "dshv-pop-range";
        input.addEventListener("input", () => {
          const next = Number(input.value);
          output.textContent = format(next);
          onInput(next);
        });
        row.appendChild(name);
        row.appendChild(input);
        row.appendChild(output);
        popover.appendChild(row);
        return input;
      };

      slider("音量", 0, 100, 5, Math.round((Number(cfg.volume) || 1) * 100), (v) => `${Math.round(v)}%`, (value) => {
        updateConfig({ volume: value / 100 });
        applyLiveVolume(value / 100);
      });
      slider("语速", 0.5, 5, 0.1, Number(cfg.rate) || 1, (v) => `${Number(v).toFixed(1)}×`, (value) => {
        updateConfig({ rate: value });
      });

      const actions = window.document.createElement("div");
      actions.className = "dshv-pop-actions";
      const test = window.document.createElement("button");
      test.type = "button";
      test.textContent = "试听";
      test.addEventListener("click", () => speakNow("你好，这是语音播报的试听。"));
      actions.appendChild(test);
      popover.appendChild(actions);
    }

    /**
     * 判断当前是深色还是浅色主题。
     * 不能死用 CSS 变量兜底：`--dsw-alias-bg-elevated` 在 DSH 里并不存在，
     * 兜底成深色底 + 主题的深色字 = 黑底黑字（浅色主题下就是截图里那样）。
     * 所以这里直接量一下页面的实际背景色，算亮度。
     */
    function parseColor(value) {
      if (!value) return null;
      const text = String(value).trim();
      const rgba = text.match(/^rgba?\(([^)]+)\)$/i);
      if (rgba) {
        const parts = rgba[1].split(/[,/\s]+/).filter(Boolean).map(Number);
        if (parts.length >= 3 && parts.every((n) => Number.isFinite(n))) {
          return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
        }
        return null;
      }
      const hex = text.match(/^#([0-9a-f]{3,8})$/i);
      if (hex) {
        const raw = hex[1];
        const expand = raw.length === 3 || raw.length === 4 ? raw.split("").map((c) => c + c).join("") : raw;
        const r = parseInt(expand.slice(0, 2), 16);
        const g = parseInt(expand.slice(2, 4), 16);
        const b = parseInt(expand.slice(4, 6), 16);
        const a = expand.length >= 8 ? parseInt(expand.slice(6, 8), 16) / 255 : 1;
        if ([r, g, b].every((n) => Number.isFinite(n))) return { r, g, b, a };
      }
      return null;
    }

    function detectTheme() {
      const probe = (element) => {
        if (!element || typeof window.getComputedStyle !== "function") return null;
        try {
          const color = parseColor(window.getComputedStyle(element).backgroundColor);
          return color && color.a > 0.2 ? color : null;
        } catch { return null; }
      };
      const candidates = [
        window.document.body,
        window.document.documentElement,
        window.document.querySelector && window.document.querySelector("[data-chat-flow]"),
      ];
      for (const element of candidates) {
        const color = probe(element);
        if (!color) continue;
        const luminance = 0.299 * color.r + 0.587 * color.g + 0.114 * color.b;
        return luminance < 128 ? "dark" : "light";
      }
      try {
        if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) return "dark";
      } catch { /* 没有 matchMedia */ }
      return "light";
    }

    function openPopover(anchor) {
      if (!window.document.body) return;
      if (!popover) { popover = buildPopover(); window.document.body.appendChild(popover); }
      if (popoverHideTimer) { window.clearTimeout(popoverHideTimer); popoverHideTimer = 0; }
      popover.dataset.theme = detectTheme();
      renderPopover();
      popover.style.display = "block";
      popover.style.visibility = "hidden";
      const rect = anchor.getBoundingClientRect();
      const width = popover.offsetWidth || 216;
      const height = popover.offsetHeight || 150;
      let left = rect.left + rect.width / 2 - width / 2;
      left = Math.max(8, Math.min(window.innerWidth - width - 8, left));
      let top = rect.top - height - 8;
      if (top < 8) top = rect.bottom + 8;
      popover.style.left = `${Math.round(left)}px`;
      popover.style.top = `${Math.round(top)}px`;
      popover.style.visibility = "visible";
    }

    // ── 设置页导航图标：官方按 section id 写死映射，插件拿不到自定义图标位，
    //    所以等它渲染出来后，把「语音播报」那一行的齿轮换成"人头在说话"。 ──
    const NAV_ICON = [
      '<circle cx="9" cy="8" r="4"/>',
      '<path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/>',
      '<path d="M15.5 6.5a5 5 0 0 1 0 7"/>',
      '<path d="M18.5 4.5a9 9 0 0 1 0 11"/>',
    ].join("");

    let navSweep = null;
    let navPatches = 0;

    function patchNavIcon() {
      let buttons = [];
      try { buttons = Array.from(window.document.querySelectorAll("button")); } catch { return; }
      for (const button of buttons) {
        if (String(button.textContent || "").trim() !== "语音播报") continue;
        const svg = button.querySelector("svg");
        if (!svg || svg.getAttribute("data-dshv-nav") === "talk") continue;
        try {
          svg.setAttribute("viewBox", "0 0 24 24");
          svg.setAttribute("fill", "none");
          svg.setAttribute("stroke", "currentColor");
          svg.setAttribute("stroke-width", "1.8");
          svg.setAttribute("stroke-linecap", "round");
          svg.setAttribute("stroke-linejoin", "round");
          svg.innerHTML = NAV_ICON;
          svg.setAttribute("data-dshv-nav", "talk");
          navPatches += 1;
        } catch { /* React 可能正在替换这个节点 */ }
      }
    }

    // ── 朗读浮窗：播报时在对话区顶部浮一条控制条 ──────────────────────────
    const ICON_PLAY = '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l11-6.5z"/></svg>';
    const ICON_PAUSE = '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/></svg>';
    const ICON_PREV = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 6 8.5 12l6 6"/></svg>';
    const ICON_NEXT = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 6l6 6-6 6"/></svg>';
    const RATES = [0.8, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5];
    let highSweep = null;
    let bar = null;
    let barPlay = null;
    let barRate = null;
    let barPrev = null;
    let barNext = null;

    function placeBar() {
      if (!bar) return;
      try {
        const flow = window.document.querySelector("[data-chat-flow]") || window.document.querySelector('[data-chat-flow-kind="assistant-step"]');
        let left = (window.innerWidth || 1000) / 2;
        let top = 64;
        if (flow) {
          const host = flow.parentElement || flow;
          const rect = host.getBoundingClientRect();
          if (rect && rect.width) left = rect.left + rect.width / 2;
          if (rect && rect.top > 8) top = rect.top + 10;
        }
        bar.style.left = `${Math.round(left)}px`;
        bar.style.top = `${Math.round(top)}px`;
      } catch { /* 布局拿不到就留在默认位置 */ }
    }

    /** 浮窗此刻的真实状态：给远端诊断用（有几个、有没有 on、显示成什么样、在哪）。 */
    const barLog = [];

    function noteBar(tag) {
      try {
        const snap = barSnapshot();
        if (!snap) return;
        barLog.push({ at: new Date().toISOString().slice(11, 19), tag, ...snap });
        if (barLog.length > 10) barLog.shift();
        report({ barLog }, true);
      } catch { /* 诊断失败无所谓 */ }
    }

    const rateLabel = (value) => {
      const num = Number(value) || 1;
      return `${Number.isInteger(num) ? num.toFixed(1) : num}×`;
    };

    function rateMenu() {
      try { return bar ? bar.querySelector(".dshv-rate-menu") : null; } catch { return null; }
    }

    function closeRateMenu() {
      const menu = rateMenu();
      if (menu && menu.classList) menu.classList.remove("dshv-rate-menu-on");
    }

    function toggleRateMenu() {
      const menu = rateMenu();
      if (!menu || !menu.classList) return;
      menu.classList.toggle("dshv-rate-menu-on");
    }

    /** 点波形：把正在念的段落滚到屏幕中间（不改变播放状态）。 */
    function jumpToReading() {
      let target = readingEl;
      if (!target) {
        const index = currentBlockIndex();
        const block = index >= 0 ? nav.blocks[index] : null;
        target = block && block.el ? block.el : null;
      }
      if (!target) return false;
      try {
        if (typeof target.scrollIntoView === "function") {
          target.scrollIntoView({ block: "center", behavior: "smooth" });
          return true;
        }
      } catch { /* 有些环境不支持参数对象 */ }
      try {
        if (typeof target.scrollIntoView === "function") { target.scrollIntoView(); return true; }
      } catch { /* 放弃 */ }
      return false;
    }

    function barSnapshot() {
      try {
        const list = Array.from(window.document.querySelectorAll(".dshv-bar"));
        const on = list.filter((node) => node.classList && node.classList.contains("dshv-bar-on"));
        const target = on[on.length - 1] || list[list.length - 1] || null;
        let display = "";
        let rect = null;
        if (target) {
          try { display = window.getComputedStyle(target).display; } catch { display = "?"; }
          try {
            const box = target.getBoundingClientRect();
            rect = [Math.round(box.left), Math.round(box.top), Math.round(box.width), Math.round(box.height)];
          } catch { rect = null; }
        }
        return { count: list.length, on: on.length, display, rect, speaking, paused };
      } catch { return null; }
    }

    function canPrev() {
      const index = currentBlockIndex();
      if (nav.blocks.length && index > 0) return true;
      const turns = chatTurns();
      const current = turnOf(nav.step);
      if (current === null) return turns.size > 0;
      return Array.from(turns.keys()).some((turn) => turn < current);
    }

    function canNext() {
      const index = currentBlockIndex();
      if (nav.blocks.length && index >= 0 && index < nav.blocks.length - 1) return true;
      const turns = chatTurns();
      const current = turnOf(nav.step);
      if (current === null) return false;
      return Array.from(turns.keys()).some((turn) => turn > current);
    }

    function syncBar() {
      if (!isActive()) return;
      if (!bar) installReaderBar();   // 启动时没建成就这会儿补上
      if (!bar) return;
      try {
      const active = speaking || paused;
      const changed = bar.classList.contains("dshv-bar-on") !== active;
      bar.classList.toggle("dshv-bar-on", active);
      // 双保险：万一别处的样式把 .dshv-bar 压成 none，行内 display 兜住
      try { bar.style.display = active ? "flex" : "none"; } catch { /* 无行内样式也不影响 */ }
      if (changed) report({ barSnapshot: barSnapshot() }, true);
      if (!active) { closeRateMenu(); return; }
      if (barPlay) {
        barPlay.innerHTML = paused ? ICON_PLAY : ICON_PAUSE;
        barPlay.title = paused ? "继续" : "暂停";
      }
      bar.classList.toggle("dshv-bar-paused", paused);
      if (barRate) barRate.textContent = rateLabel(cfg.rate);
      try {
        const items = bar && bar.querySelectorAll ? bar.querySelectorAll(".dshv-rate-item") : [];
        const current = Number(cfg.rate) || 1;
        for (const item of items) {
          const value = Number(item.dataset ? item.dataset.rate : 0);
          item.classList.toggle("dshv-rate-item-on", Math.abs(value - current) < 0.001);
        }
      } catch { /* 菜单没建好也不影响出声 */ }
      if (barPrev) barPrev.disabled = !canPrev();
      if (barNext) barNext.disabled = !canNext();
      placeBar();
      } catch { /* 视图异常不该影响出声 */ }
    }

    function installReaderBar() {
      if (bar) return;
      const doc = window.document;
      const el = doc.createElement("div");
      el.className = "dshv-bar";

      const play = doc.createElement("button");
      play.type = "button";
      play.className = "dshv-bar-play";
      play.title = "暂停";
      play.innerHTML = ICON_PAUSE;
      play.addEventListener("click", () => {
        if (paused) resumeAll(); else pauseAll();
        syncBar();
      });

      // 波形兼作"定位"按钮：点一下把正在念的段落滚到屏幕中间
      const wave = doc.createElement("button");
      wave.type = "button";
      wave.className = "dshv-wave";
      wave.title = "定位到正在念的段落";
      for (let index = 0; index < 5; index++) wave.appendChild(doc.createElement("i"));
      wave.addEventListener("click", () => jumpToReading());

      const rate = doc.createElement("button");
      rate.type = "button";
      rate.className = "dshv-bar-rate";
      rate.title = "语速";
      rate.textContent = rateLabel(cfg.rate);
      rate.addEventListener("click", (event) => {
        event.stopPropagation();
        toggleRateMenu();
      });

      // 向下展开的倍速菜单（点空白处 / Esc 收起）
      const menu = doc.createElement("div");
      menu.className = "dshv-rate-menu";
      for (const value of RATES) {
        const item = doc.createElement("button");
        item.type = "button";
        item.className = "dshv-rate-item";
        item.dataset.rate = String(value);
        item.textContent = rateLabel(value);
        item.addEventListener("click", (event) => {
          event.stopPropagation();
          updateConfig({ rate: value });
          closeRateMenu();
          syncBar();
        });
        menu.appendChild(item);
      }

      const close = doc.createElement("button");
      close.type = "button";
      close.className = "dshv-bar-close";
      close.title = "停止朗读";
      close.textContent = "✕";
      close.addEventListener("click", () => {
        stopAll();
        syncBar();
      });

      // 跳段：上一段 / 下一段
      const prev = doc.createElement("button");
      prev.type = "button";
      prev.className = "dshv-bar-skip";
      prev.title = "上一段";
      prev.innerHTML = ICON_PREV;
      prev.addEventListener("click", () => { skipPrev(); syncBar(); });

      const next = doc.createElement("button");
      next.type = "button";
      next.className = "dshv-bar-skip";
      next.title = "下一段";
      next.innerHTML = ICON_NEXT;
      next.addEventListener("click", () => { skipNext(); syncBar(); });

      el.appendChild(play);
      el.appendChild(wave);
      el.appendChild(rate);
      el.appendChild(prev);
      el.appendChild(next);
      el.appendChild(close);
      el.appendChild(menu);
      doc.body.appendChild(el);
      // 点浮窗外面 / 按 Esc → 收起倍速菜单
      doc.addEventListener("mousedown", (event) => {
        if (!bar) return;
        if (bar.contains && bar.contains(event.target)) return;
        closeRateMenu();
      }, true);
      doc.addEventListener("keydown", (event) => {
        if (event && event.key === "Escape") closeRateMenu();
      }, true);

      bar = el;
      barPlay = play;
      barRate = rate;
      barPrev = prev;
      barNext = next;
      window.addEventListener("resize", placeBar);
    }

    // ── 与「引用文本」同框的选字按钮（Chat text-interaction 插槽）───────────
    // DSH 自己会把选区操作渲染成一条浮动条；注册进来就能和「引用文本」并排显示，
    // 比我们自己飘一个药丸更贴合界面，也不会出现两个按钮各飘一处。
    // 是否把选区按钮并进官方浮动条（和「引用文本」并排）。
    // 默认 false：插槽那条路在这版没渲染出来，会连按钮一起消失，所以还是自己画药丸。
    const CHAT_SLOT = false;
    let slotInteraction = false;
    let slotPath = "none";

    function VoiceSelectionAction({ dismiss, readText, clearSelection }) {
      return h("button", {
        type: "button",
        className: "dshv-tiact",
        onPointerDown: (event) => { try { event.preventDefault(); } catch { /* 非浏览器事件 */ } },
        onClick: () => {
          let text = "";
          try { text = String((readText && readText()) || "").trim(); } catch { text = ""; }
          try { clearSelection && clearSelection(); } catch { /* 选区已失效 */ }
          try { dismiss && dismiss(); } catch { /* 面板已关闭 */ }
          if (text) speakNow(text);
        },
      }, "念这段");
    }

    function registerSelectionAction(ctx) {
      if (!ctx || !ctx.slots || !ctx.effect) return false;
      const setup = (ui) => {
        if (!ui || !ui.interactions) return;
        try {
          ctx.effect(() => ui.interactions.register({
            id: "dsh-voice",
            onInteraction(request) {
              if (!request || request.trigger !== "selection") return;
              let text = null;
              try { text = request.readText(); } catch { text = null; }
              if (!text || !String(text).trim()) return;
              try { request.open(); } catch { /* 打开失败就不显示按钮 */ }
            },
          }), "dsh-voice: selection interaction");
          ctx.slots.inject("conversation.chat.text-interaction", () => ctx.slots.register({
            name: "conversation.chat.text-interaction",
            key: "voice-read",
          }, VoiceSelectionAction), "dsh-voice: selection action");
          slotInteraction = true;
          slotPath = "direct";
        } catch {
          slotInteraction = false;
        }
      };
      // 服务已经就绪就直接接；没就绪就用 cordis 的可选注入等它出现
      let direct = null;
      try { direct = (ctx.get && ctx.get("uiConversation")) || ctx.uiConversation || null; } catch { direct = null; }
      if (direct) { setup(direct); return slotInteraction; }
      try {
        if (typeof ctx.inject === "function") {
          ctx.inject(["uiConversation"], (child) => { slotPath = "inject"; setup(child && child.uiConversation); });
        }
      } catch { /* 没有可选注入就只保留自绘药丸 */ }
      return slotInteraction;
    }

    // ── 点段落朗读：点哪段，就从哪段往下念 ──────────────────────────────────
    /** 点段落的判断逻辑单独拎出来：方便测试，也方便在状态里看到为什么跳过。 */
    const clickStats = { read: 0, skip: {} };

    function noteClick(result) {
      if (result === "read") { clickStats.read += 1; return; }
      clickStats.skip[result] = (clickStats.skip[result] || 0) + 1;
    }

    function resolveParagraphClick(event) {
      if (!cfg.clickRead) return "off";
      if (!event || event.defaultPrevented) return "prevented";
      if (typeof event.button === "number" && event.button !== 0) return "button";
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return "modifier";
      const target = event.target;
      if (!target || typeof target.closest !== "function") return "no-target";
      // 链接、按钮、输入框、代码块这些不是"段落"，别抢它们的点击
      if (target.closest("a, button, input, textarea, select, summary, pre, [contenteditable='true'], [contenteditable='']")) return "interactive";
      let selection = null;
      try { selection = window.getSelection(); } catch { selection = null; }
      if (selection && !selection.isCollapsed && String(selection).trim()) return "selection";
      const block = target.closest(BLOCK_SELECTOR);
      if (!block || !block.closest) return "no-block";
      const step = block.closest('[data-chat-flow-kind="assistant-step"][data-chat-turn]');
      if (!step) return "no-step";
      const parsed = blocksOf(step, cfg.skipCode);
      if (!parsed.text || !parsed.blocks.length) return "no-text";
      let index = -1;
      for (let i = 0; i < parsed.blocks.length; i++) {
        const el = parsed.blocks[i].el;
        if (el === block || (el.contains && el.contains(block)) || (block.contains && block.contains(el))) { index = i; break; }
      }
      if (index < 0) return "no-index";
      const start = parsed.blocks[index].start;
      if (!(start >= 0) || start >= parsed.text.length) return "bad-offset";
      trace(`click-para turn=${step.getAttribute("data-chat-turn")} block=${index}/${parsed.blocks.length} at=${start}`);
      speakStepFrom(step, parsed, index);
      return "read";
    }

    function isActive() {
      try { return window.__dshVoiceActive === INSTANCE; } catch { return true; }
    }

    function handleParagraphClick(event) {
      if (!isActive()) return "stale";
      const result = resolveParagraphClick(event);
      noteClick(result);
      try {
        if (result !== "read" && event && event.target && event.target.closest && event.target.closest("[data-chat-flow]")) {
          trace(`click-para skip:${result}`);
        }
      } catch { /* 记日志失败无所谓 */ }
      return result;
    }

    function installParagraphReader() {
      if (!window.document.body) return () => {};
      let lastEvent = null;
      const onClick = (event) => {
        // 只挂 window 捕获阶段一处；万一同一个事件被重复派发，用对象身份去重
        if (event === lastEvent) return;
        lastEvent = event;
        try { handleParagraphClick(event); } catch { /* 点段落失败不该影响页面 */ }
      };
      window.addEventListener("click", onClick, true);
      return () => {
        try { window.removeEventListener("click", onClick, true); } catch { /* 已卸载 */ }
      };
    }

    // ── 选字阅读：选中一段就冒一个「念这段」 ────────────────────────────────
    function installSelectionReader() {
      if (!window.document.body) return () => {};
      const chip = window.document.createElement("button");
      chip.type = "button";
      chip.className = "dshv-chip";
      chip.innerHTML = [
        '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">',
        '<path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/>',
        "</svg><span>念这段</span>",
      ].join("");
      chip.style.display = "none";
      window.document.body.appendChild(chip);

      const hide = () => { chip.style.display = "none"; chip.dataset.text = ""; };

      chip.addEventListener("mousedown", (event) => event.preventDefault());
      chip.addEventListener("click", () => {
        const text = chip.dataset.text;
        hide();
        if (text) speakNow(text);
      });

      // 药丸跟着鼠标走：鼠标在哪松手，就出现在哪
      let pointer = { x: 0, y: 0, ok: false };
      const showChip = (text, fallback) => {
        chip.dataset.text = text;
        chip.style.display = "inline-flex";
        const width = 84;
        let left;
        let top;
        if (pointer.ok) {
          left = pointer.x + 12;
          top = pointer.y + 16;
        } else if (fallback) {
          left = fallback.left + (fallback.width || 0) / 2 - width / 2;
          top = fallback.top - 38;
        } else {
          left = 24;
          top = 24;
        }
        left = Math.max(8, Math.min((window.innerWidth || 1000) - width - 8, left));
        top = Math.max(8, Math.min((window.innerHeight || 800) - 40, top));
        chip.style.left = `${Math.round(left)}px`;
        chip.style.top = `${Math.round(top)}px`;
      };

      let timer = 0;
      const onSelection = (event) => {
        // 点击按钮本身引发的 mouseup 不要重新弹按钮，否则按钮会跟着鼠标越跑越远
        if (event && insideChip(event.target)) return;
        if (event && typeof event.clientX === "number" && typeof event.clientY === "number") {
          pointer = { x: event.clientX, y: event.clientY, ok: true };
        }
        if (timer) window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          timer = 0;
          if (!cfg.selection || !isActive()) { hide(); return; }
          let selection = null;
          try { selection = window.getSelection(); } catch { selection = null; }
          const anchor = selection && selection.anchorNode;
          const anchorEl = anchor && (anchor.nodeType === 1 ? anchor : anchor.parentElement);

          // 输入框（textarea / input）的选区不在 window.getSelection 里，得从元素自己身上取
          let field = null;
          try { field = anchorEl && anchorEl.closest ? anchorEl.closest("textarea, input") : null; } catch { field = null; }

          if (field && !(field.closest && field.closest('[role="dialog"]'))) {
            const start = Number(field.selectionStart);
            const end = Number(field.selectionEnd);
            if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) { hide(); return; }
            const value = String(field.value || "").slice(start, end).trim();
            if (value.length < 2 || value.length > 3000) { hide(); return; }
            let box = null;
            try { box = field.getBoundingClientRect(); } catch { box = null; }
            showChip(value, box);
            return;
          }

          if (!selection || selection.isCollapsed || selection.rangeCount === 0) { hide(); return; }
          const text = String(selection.toString() || "").trim();
          if (text.length < 2 || text.length > 3000) { hide(); return; }
          // 聊天区 或 输入框（contenteditable 编辑器）都算
          const inChat = anchorEl && anchorEl.closest && anchorEl.closest("[data-chat-flow], [data-chat-turn], [data-chat-flow-kind]");
          const inEditor = anchorEl && anchorEl.closest && anchorEl.closest('[contenteditable="true"], [contenteditable=""]');
          if (!inChat && !inEditor) { hide(); return; }
          // 聊天区交给 Chat 的浮动条（和「引用文本」同一框），这里不再飘自己的药丸
          if (inChat && slotInteraction) { hide(); return; }
          let rect = null;
          try { rect = selection.getRangeAt(0).getBoundingClientRect(); } catch { rect = null; }
          if (!rect || (!rect.width && !rect.height)) {
            // 编辑器里选区的 rect 偶尔是 0，退回到元素本身的框
            try { rect = inEditor ? anchorEl.getBoundingClientRect() : null; } catch { rect = null; }
          }
          showChip(text, rect);
        }, 60);
      };

      // 注意：按钮里现在有 <svg>/<span>，target 会是里面的子节点，
      // 用 !== chip 判断会在 mousedown 时把自己关掉——点了没反应，mouseup 又把按钮换个位置弹出来。
      const insideChip = (target) => Boolean(target && chip.contains && chip.contains(target));
      const onDown = (event) => { if (!insideChip(event.target)) hide(); };
      const onKey = (event) => { if (event.key === "Escape") hide(); };

      window.document.addEventListener("mouseup", onSelection, true);
      window.document.addEventListener("keyup", onSelection, true);
      window.document.addEventListener("mousedown", onDown, true);
      window.document.addEventListener("keydown", onKey, true);
      window.addEventListener("scroll", hide, true);

      return () => {
        try { window.document.removeEventListener("mouseup", onSelection, true); } catch { /* 已卸载 */ }
        try { window.document.removeEventListener("keyup", onSelection, true); } catch { /* 已卸载 */ }
        try { window.document.removeEventListener("mousedown", onDown, true); } catch { /* 已卸载 */ }
        try { window.document.removeEventListener("keydown", onKey, true); } catch { /* 已卸载 */ }
        try { window.removeEventListener("scroll", hide, true); } catch { /* 已卸载 */ }
        try { chip.remove(); } catch { /* 已卸载 */ }
        if (timer) window.clearTimeout(timer);
      };
    }

    // ── 设置页 ─────────────────────────────────────────────────────────────
    const CSS = [
      ".dshv{max-width:760px;color:var(--dsw-alias-label-primary);display:flex;flex-direction:column;gap:6px}",
      ".dshv-title{margin:0;font-size:16px;font-weight:500;line-height:24px}",
      ".dshv-intro{color:var(--dsw-alias-label-tertiary);margin:0 0 4px;font-size:13px;line-height:20px}",
      ".dshv-rows{display:flex;flex-direction:column}",
      ".dshv-row{display:flex;justify-content:space-between;align-items:flex-start;gap:12px 20px;padding:10px 0;border-bottom:.5px solid var(--dsw-alias-border-l2);flex-wrap:wrap}",
      ".dshv-row:last-child{border-bottom:none}",
      ".dshv-row>div:first-child{flex:1;min-width:190px}",
      ".dshv-label{font-size:13px;line-height:19px}",
      ".dshv-hint{color:var(--dsw-alias-label-tertiary);margin-top:3px;font-size:11.5px;line-height:17px;white-space:pre-line}",
      ".dshv-input,.dshv-select{background:transparent;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;color:var(--dsw-alias-label-primary);font-size:12.5px;height:28px;padding:0 8px;min-width:190px;max-width:320px;outline:none}",
      ".dshv-input:focus-visible,.dshv-select:focus-visible{border-color:var(--dsw-alias-brand-primary)}",
      ".dshv-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px;padding-top:12px;border-top:.5px solid var(--dsw-alias-border-l2)}",
      ".dshv-btn{background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-foreground,#fff);border:none;border-radius:6px;font-size:12.5px;height:30px;padding:0 12px;cursor:pointer}",
      ".dshv-btn:disabled{opacity:.5;cursor:default}",
      ".dshv-btn2{background:transparent;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}",
      ".dshv-out{white-space:pre-wrap;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary);background:rgba(127,127,127,.08);border-radius:8px;padding:10px 12px;max-height:220px;overflow:auto;margin-top:10px}",
      ".dshv-badge{display:inline-block;font-size:11px;line-height:16px;padding:1px 7px;border-radius:999px;background:rgba(127,127,127,.14);color:var(--dsw-alias-label-secondary);margin-left:6px}",
      ".dshv-badge.ok{background:rgba(46,160,67,.16);color:#2ea043}",
      ".dshv-badge.bad{background:rgba(220,60,60,.16);color:#e5534b}",
      ".dshv-range{width:190px}",
      // 消息操作栏里的小喇叭
      ".dshv-act{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:none;background:transparent;color:inherit;opacity:.55;cursor:pointer;border-radius:4px;transition:opacity .12s ease,background .12s ease}",
      ".dshv-act:hover{opacity:1;background:rgba(127,127,127,.14)}",
      ".dshv-act[data-speaking='1']{opacity:1;color:var(--dsw-alias-brand-primary,#4d6bfe)}",
      // 悬停小面板：底色按主题明暗切换（别用不存在的 token 兜成黑底黑字）
      ".dshv-pop{position:fixed;z-index:2147483000;width:220px;box-sizing:border-box;padding:10px 12px;border-radius:10px;font-family:inherit;font-size:12px;display:none}",
      ".dshv-pop[data-theme='light']{background:#ffffff;color:#1b1b1f;border:.5px solid rgba(0,0,0,.14);box-shadow:0 10px 30px rgba(0,0,0,.18)}",
      ".dshv-pop[data-theme='dark']{background:#232428;color:#eceff4;border:.5px solid rgba(255,255,255,.16);box-shadow:0 10px 30px rgba(0,0,0,.45)}",
      ".dshv-pop-title{font-size:12px;font-weight:600;margin-bottom:8px;opacity:.85}",
      ".dshv-pop-row{display:flex;align-items:center;gap:8px;margin:6px 0;justify-content:space-between}",
      ".dshv-pop-row>span:first-child{white-space:nowrap}",
      ".dshv-pop-range{flex:1;min-width:0;accent-color:#4d6bfe}",
      ".dshv-pop-value{width:38px;text-align:right;opacity:.62}",
      ".dshv-pop-actions{display:flex;gap:8px;margin-top:10px}",
      ".dshv-pop-actions button{flex:1;height:26px;border-radius:6px;border:.5px solid currentColor;background:transparent;color:inherit;font-size:12px;cursor:pointer;opacity:.85}",
      ".dshv-pop-actions button:hover{background:rgba(127,127,127,.16);opacity:1}",
      // 选字阅读的小药丸
      // 选字阅读的小药丸：白色、跟着鼠标走，和复制键一个色调
      ".dshv-chip{position:fixed;z-index:2147483001;display:none;align-items:center;gap:5px;height:28px;padding:0 11px 0 9px;border-radius:8px;border:.5px solid rgba(0,0,0,.12);background:#fff;color:#1a1a1a;font-size:12px;line-height:1;cursor:pointer;box-shadow:0 2px 10px rgba(0,0,0,.14)}",
      ".dshv-chip:hover{background:#f3f4f6}",
      ".dshv-chip svg{flex:none}",
      // 和「引用文本」同一个浮动条里的按钮：直接沿用官方那套 token，保证样式一致
      ".dshv-tiact{corner-shape:round;background:var(--dsw-alias-button-floating-fill);--dsw-elevation-stroke-color:var(--dsw-alias-border-l3);box-shadow:var(--dsw-elevation-panel);color:var(--dsw-alias-label-primary);font:var(--dsw-font-xs-13);cursor:pointer;border:none;border-radius:999px;padding:5px 10px}",
      ".dshv-tiact:hover{background:var(--dsw-alias-button-floating-hover)}",
      // 朗读浮窗
      ".dshv-bar{position:fixed;z-index:2147483600;display:none;align-items:center;gap:10px;height:40px;padding:0 8px 0 6px;border-radius:999px;background:#fff;color:#1a1a1a;border:.5px solid rgba(0,0,0,.10);box-shadow:0 6px 24px rgba(0,0,0,.16);transform:translateX(-50%)}",
      ".dshv-bar-on{display:flex}",
      ".dshv-bar-play{width:28px;height:28px;border-radius:50%;border:none;background:#eceef1;color:#1a1a1a;display:flex;align-items:center;justify-content:center;cursor:pointer;padding:0}",
      ".dshv-bar-play:hover{background:#e2e5e9}",
      ".dshv-wave{display:flex;align-items:center;gap:2.5px;height:18px;padding:2px 5px;border:none;background:transparent;border-radius:8px;cursor:pointer}",
      ".dshv-wave:hover{background:#f1f2f4}",
      ".dshv-wave i{width:3px;height:6px;border-radius:2px;background:#4d6bfe;animation:dshv-wave 1.05s ease-in-out infinite}",
      ".dshv-wave i:nth-child(2){animation-delay:.15s}",
      ".dshv-wave i:nth-child(3){animation-delay:.3s}",
      ".dshv-wave i:nth-child(4){animation-delay:.45s}",
      ".dshv-wave i:nth-child(5){animation-delay:.6s}",
      ".dshv-bar-paused .dshv-wave i{animation-play-state:paused;height:6px}",
      "@keyframes dshv-wave{0%,100%{height:5px}50%{height:16px}}",
      ".dshv-bar-rate{height:26px;padding:0 10px;border-radius:8px;border:none;background:#f1f2f4;color:#1a1a1a;font-size:12px;line-height:1;cursor:pointer}",
      ".dshv-bar-rate:hover{background:#e6e8eb}",
      ".dshv-bar-skip{width:26px;height:26px;display:flex;align-items:center;justify-content:center;border:none;background:transparent;color:#4a4f55;cursor:pointer;border-radius:7px;padding:0}",
      ".dshv-bar-skip:hover{background:#f1f2f4;color:#1a1a1a}",
      ".dshv-bar-skip:disabled{opacity:.3;cursor:default;background:transparent}",
      ".dshv-rate-menu{position:absolute;top:calc(100% + 8px);left:50%;transform:translateX(-50%);display:none;flex-direction:column;gap:2px;min-width:96px;max-height:260px;overflow:auto;padding:5px;border-radius:12px;background:#fff;border:.5px solid rgba(0,0,0,.10);box-shadow:0 10px 28px rgba(0,0,0,.18);z-index:2}",
      ".dshv-rate-menu-on{display:flex}",
      ".dshv-rate-item{border:none;background:transparent;border-radius:8px;padding:6px 10px;font-size:12px;line-height:1.2;color:#1a1a1a;text-align:left;cursor:pointer;white-space:nowrap}",
      ".dshv-rate-item:hover{background:#f1f2f4}",
      ".dshv-rate-item-on{background:#eef1ff;color:#2f4bdb;font-weight:600}",
      ".dshv-bar-close{width:26px;height:26px;border:none;background:transparent;color:#6b7075;cursor:pointer;border-radius:7px;font-size:13px;padding:0}",
      ".dshv-bar-close:hover{background:#f1f2f4;color:#1a1a1a}",
      // 正在朗读的段落：一条下划线 + 淡底，扫一眼就知道念到哪
      ".dshv-reading{text-decoration:underline;text-decoration-thickness:3px;text-underline-offset:5px;text-decoration-color:#4d6bfe;background:rgba(77,107,254,.08);border-radius:4px;transition:background .15s ease}",
      // 行内小方框自己那道线：方框里的字也要有线
      ".dshv-reading-inline{text-decoration:underline;text-decoration-thickness:2.5px;text-underline-offset:5px;text-decoration-color:#4d6bfe}",
    ].join("");

    function injectCss() {
      const id = "dsh-voice/section.css";
      // 用"原地覆盖"而不是"有了就跳过"：插件热重载时旧 <style> 可能还挂在页面上，
      // 跳过就会留下上一版的配色（比如那个黑底黑字的小面板）。
      let tag = window.document.querySelector(`style[data-plugin-css="${id}"]`);
      if (!tag) {
        tag = window.document.createElement("style");
        tag.dataset.plugin = "dsh-voice";
        tag.dataset.pluginCss = id;
        window.document.head.appendChild(tag);
      }
      tag.textContent = CSS;
    }

    /** 量一下小面板实际算出来的颜色：远端就能确认"到底是白底还是黑底"。 */
    let popoverCssProbe = null;

    function probePopoverCss() {
      try {
        const probe = window.document.createElement("div");
        probe.className = "dshv-pop";
        probe.setAttribute("data-theme", "light");
        probe.style.cssText = "position:fixed;left:-9999px;top:-9999px;visibility:hidden";
        window.document.body.appendChild(probe);
        const computed = window.getComputedStyle(probe);
        const result = { background: computed.backgroundColor, color: computed.color };
        probe.remove();
        popoverCssProbe = result;
        return result;
      } catch { return null; }
    }

    function Row({ label, hint, children }) {
      return h("div", { className: "dshv-row" },
        h("div", null,
          h("div", { className: "dshv-label" }, label),
          hint ? h("div", { className: "dshv-hint" }, hint) : null),
        children);
    }

    function Switch({ checked, onChange }) {
      return h("input", {
        type: "checkbox",
        checked: !!checked,
        onChange: (event) => onChange(event.target.checked),
        style: { width: "16px", height: "16px", marginTop: "2px", cursor: "pointer" },
      });
    }

    function VoiceSection() {
      const [state, setState] = useState(cfg);
      const [host, setHost] = useState({ loading: true, ok: false, voices: [], error: "", default: "" });
      const [voices, setVoices] = useState(() => browserVoices());
      const [isSpeaking, setIsSpeaking] = useState(speaking);
      const [isPaused, setIsPaused] = useState(paused);
      const [notice, setNotice] = useState("");
      const mounted = useRef(true);

      useEffect(() => {
        injectCss();
        mounted.current = true;
        const offCfg = subscribeConfig((next) => setState({ ...next }));
        const offSpeak = subscribeSpeaking(setIsSpeaking);
        const offPause = subscribePaused(setIsPaused);
        const api = synth();
        const onVoices = () => setVoices(browserVoices());
        if (api && typeof api.addEventListener === "function") api.addEventListener("voiceschanged", onVoices);
        onVoices();
        return () => {
          mounted.current = false;
          offCfg();
          offSpeak();
          offPause();
          if (api && typeof api.removeEventListener === "function") api.removeEventListener("voiceschanged", onVoices);
        };
      }, []);

      const loadHostVoices = useCallback(async () => {
        setHost((prev) => ({ ...prev, loading: true }));
        try {
          const response = await apiFetch(API + "/voices", { credentials: "include", headers: { accept: "application/json" } });
          const payload = await response.json();
          if (!mounted.current) return;
          setHost({
            loading: false,
            ok: !!payload.ok,
            voices: Array.isArray(payload.voices) ? payload.voices : [],
            error: payload.error || "",
            default: payload.default || "",
          });
        } catch (error) {
          if (!mounted.current) return;
          setHost({ loading: false, ok: false, voices: [], error: String((error && error.message) || error), default: "" });
        }
      }, []);

      useEffect(() => { loadHostVoices(); }, [loadHostVoices]);

      const set = (patch) => { updateConfig(patch); setState({ ...cfg }); };

      const sample = "你好，我是 DeepSeek Harness。语音播报已经接好了，现在你听到的就是我的声音。";
      const test = () => { setNotice(""); enqueue(sample); };
      const togglePause = () => { if (paused) resumeAll(); else pauseAll(); };

      const chineseHost = host.voices.filter((v) => /zh|Chinese/i.test(`${v.culture} ${v.name}`));
      const chineseBrowser = voices.filter((v) => /^zh/i.test(v.lang || ""));

      const browserOk = voices.length > 0;
      const hostOk = host.ok && host.voices.filter((v) => v.enabled !== false).length > 0;

      // 音色下拉跟着"声音引擎"切：浏览器 / 本机 SAPI 各一套
      const sourceKey = state.engine === "sapi" ? "sapi" : "browser";
      const voiceOptions = sourceKey === "sapi"
        ? host.voices.map((v) => ({ value: v.name, label: `${v.name} · ${v.culture}` }))
        : voices.map((v) => ({ value: v.voiceURI, label: `${v.name} · ${v.lang}` }));
      const currentVoice = sourceKey === "sapi" ? state.hostVoice : state.voiceURI;
      const applyVoice = (value) => set(sourceKey === "sapi" ? { hostVoice: value } : { voiceURI: value });
      const voiceHint = sourceKey === "sapi"
        ? (host.loading ? "读取中…" : (host.error || `本机 SAPI 共 ${host.voices.length} 个，其中中文 ${chineseHost.length} 个`))
        : (voices.length ? `浏览器音色共 ${voices.length} 个，其中中文 ${chineseBrowser.length} 个` : "这个环境没有暴露浏览器音色，请改用 SAPI");

      const effective = cfg.engine === "browser" ? (browserOk ? "浏览器" : "无可用")
        : cfg.engine === "sapi" ? (hostOk ? "SAPI" : "无可用")
          : (browserOk ? "浏览器" : hostOk ? "SAPI" : "无可用");

      return h("div", { className: "dshv" },
        h("h2", { className: "dshv-title" }, "语音播报"),
        h("p", { className: "dshv-intro" },
          "把已经说完的回复念出来。只念你屏幕上看到的那一段，思考过程和工具调用不念，代码块默认跳过。"),

        h("div", { className: "dshv-rows" },
          h(Row, { label: "总开关", hint: "关掉就不再自动念；消息栏里的小喇叭仍然可以手点着念" },
            h(Switch, { checked: state.enabled, onChange: (value) => set({ enabled: value }) })),

          h(Row, { label: "选字阅读", hint: "选中聊天区或输入框里的任意文字，冒出一个「念这段」" },
            h(Switch, { checked: state.selection, onChange: (value) => set({ selection: value }) })),

          h(Row, { label: "点击段落朗读", hint: "在回复里点某一段，就从那一段开始往下念（不碰链接、按钮和代码块）" },
            h(Switch, { checked: state.clickRead, onChange: (value) => set({ clickRead: value }) })),

          h(Row, { label: "声音引擎", hint: `当前实际使用：${effective}` },
            h("select", {
              className: "dshv-select",
              value: state.engine,
              onChange: (event) => set({ engine: event.target.value }),
            },
              h("option", { value: "auto" }, "自动（优先浏览器）"),
              h("option", { value: "browser" }, "浏览器 Web Speech"),
              h("option", { value: "sapi" }, "Windows SAPI（本机合成）"))),

          h(Row, { label: "音色", hint: voiceHint },
            h("select", {
              className: "dshv-select",
              value: currentVoice,
              onChange: (event) => applyVoice(event.target.value),
            },
              h("option", { value: "" }, "自动选择（优先中文）"),
              voiceOptions.map((option, index) => h("option", { key: `${option.value}-${index}`, value: option.value }, option.label)))),

          h(Row, { label: "语速", hint: `${Number(state.rate).toFixed(1)}×` },
            h("input", {
              className: "dshv-range", type: "range", min: 0.5, max: 5, step: 0.1,
              value: state.rate, onChange: (event) => set({ rate: Number(event.target.value) }),
            })),

          h(Row, { label: "音调", hint: `${Number(state.pitch).toFixed(1)}（只对浏览器引擎有效）` },
            h("input", {
              className: "dshv-range", type: "range", min: 0.5, max: 2, step: 0.1,
              value: state.pitch, onChange: (event) => set({ pitch: Number(event.target.value) }),
            })),

          h(Row, { label: "音量", hint: `${Math.round(Number(state.volume) * 100)}%` },
            h("input", {
              className: "dshv-range", type: "range", min: 0, max: 1, step: 0.05,
              value: state.volume, onChange: (event) => set({ volume: Number(event.target.value) }),
            })),

          h(Row, { label: "判定说完的静默", hint: `${state.settleMs} 毫秒；调大更稳，调小更快出声` },
            h("input", {
              className: "dshv-input", type: "number", min: 300, max: 5000, step: 100,
              value: state.settleMs, onChange: (event) => set({ settleMs: Number(event.target.value) }),
            })),

          h(Row, { label: "单句最长字数", hint: `${state.maxChars} 字；太长会切成多段念` },
            h("input", {
              className: "dshv-input", type: "number", min: 60, max: 500, step: 20,
              value: state.maxChars, onChange: (event) => set({ maxChars: Number(event.target.value) }),
            })),

          h(Row, { label: "跳过代码块", hint: "整块代码不念；句子里的行内代码照念" },
            h(Switch, { checked: state.skipCode, onChange: (value) => set({ skipCode: value }) }))),

        h("div", { className: "dshv-actions" },
          h("button", { className: "dshv-btn", onClick: test }, isSpeaking ? "正在说话…" : "试听一句"),
          h("button", { className: "dshv-btn dshv-btn2", onClick: togglePause, disabled: !isSpeaking && !isPaused }, isPaused ? "继续" : "暂停"),
          h("button", { className: "dshv-btn dshv-btn2", onClick: () => loadHostVoices() }, host.loading ? "刷新中…" : "刷新音色"),
          h("button", {
            className: "dshv-btn dshv-btn2",
            onClick: () => {
              updateConfig({ enabled: true, engine: "auto" });
              setState({ ...cfg });
              setNotice("已恢复默认：自动引擎 + 开启播报");
            },
          }, "一键恢复默认")),

        notice ? h("div", { className: "dshv-hint" }, notice) : null,

        h("div", { className: "dshv-out" },
          `浏览器 Web Speech：${browserOk ? "可用" : "不可用"}（${voices.length} 个音色）\n`,
          `Windows SAPI：${host.loading ? "检测中" : hostOk ? "可用" : "不可用"}${host.error ? `（${host.error}）` : `（${host.voices.length} 个音色）`}\n`,
          `实际引擎：${effective}\n`,
          `自动播报：${cfg.enabled ? "开" : "关"} · 选字阅读：${cfg.selection ? "开" : "关"}${isSpeaking ? " · 正在播报" : ""}\n`,
          `最近错误：${errors.length ? errors[errors.length - 1] : "无"}`));
    }

    // ── 挂载 ───────────────────────────────────────────────────────────────
    let booted = null;

    function boot() {
      if (booted) return booted;
      // 同一页面里可能有旧实例（热重载留下）：先把它们彻底停掉，再接管。
      // 否则每个实例都挂着点击/选区监听，一次点击被好几份代码同时处理——互相 stopAll，
      // 表现就是"第二次点击浮窗没了、也没声音"。
      try {
        if (typeof window.__dshVoiceTeardown === "function" && window.__dshVoiceTeardown !== booted) {
          window.__dshVoiceTeardown();
        }
      } catch { /* 旧实例拆不干净也不阻塞 */ }
      // 只有最新实例有资格操作 UI / 出声
      try { window.__dshVoiceActive = INSTANCE; } catch { /* 无妨 */ }
      injectCss();
      popoverCssProbe = probePopoverCss();
      // 热重载会在页面里留下上一版实例的浮层和按钮：它们带着旧代码和旧文案，
      // 用户点到的可能是"僵尸"。先全部清掉，再让本实例重建。
      try {
        for (const node of window.document.querySelectorAll(".dshv-pop, .dshv-chip, .dshv-act, .dshv-bar")) node.remove();
      } catch { /* 清不掉就算了 */ }
      startWatching();
      sweepRowActions();
      rowSweep = window.setInterval(sweepRowActions, 600);
      // 朗读高亮的补线器：React 重渲染会把 class 冲掉，定期补回来
      highSweep = window.setInterval(keepHighlight, 400);
      // 设置页是懒加载的：等它渲染出来再把导航图标换成人头说话
      patchNavIcon();
      navSweep = window.setInterval(patchNavIcon, 800);
      // 心跳：每 30 秒把当前自检状态落一次盘，页面不动也能查到真实状态。
      heartBeat = window.setInterval(() => report({ heartbeat: true }, true), 30000);
      const disposeSelection = installSelectionReader();
      const disposeClickRead = installParagraphReader();
      installReaderBar();
      // 播报状态一变，顶部浮窗跟着变（出现/消失、播放/暂停、倍速）
      const offBarSpeak = subscribeSpeaking(() => syncBar());
      const offBarPause = subscribePaused(() => syncBar());
      trace(`boot v${CLIENT_VERSION}: enabled=${cfg.enabled} 浏览器音色=${browserVoices().length}`);
      report({ watching: true }, true);
      probe();
      // 播报开关 + 首次问候：真出过声才算"打过招呼"，否则下次刷新还会再试一次
      // （只认成功，不认"我发过请求了"——静音失败的时候用户得知道）。
      if (cfg.enabled && !cfg.greetedOk) {
        trace("greeting scheduled");
        window.setTimeout(() => {
          updateConfig({ greeted: true });
          trace("greeting firing");
          enqueue("语音播报已经装好了。我现在可以把我回复的内容念给你听。");
        }, 1600);
      }

      booted = () => {
        stopWatching();
        stopAll();
        closePopover();
        if (rowSweep) { window.clearInterval(rowSweep); rowSweep = null; }
        if (heartBeat) { window.clearInterval(heartBeat); heartBeat = null; }
        if (navSweep) { window.clearInterval(navSweep); navSweep = null; }
        if (highSweep) { window.clearInterval(highSweep); highSweep = null; }
        try { disposeSelection(); } catch { /* 已摘掉 */ }
        try { disposeClickRead(); } catch { /* 已摘掉 */ }
        try { offBarSpeak(); offBarPause(); } catch { /* 已摘掉 */ }
        try { bar && bar.remove(); } catch { /* 已摘掉 */ }
        bar = null;
        barPlay = null;
        barPrev = null;
        barNext = null;
        barRate = null;
        for (const node of ownButtons) { try { node.remove(); } catch { /* 已摘掉 */ } }
        ownButtons.clear();
        try { popover && popover.remove(); } catch { /* 已摘掉 */ }
        popover = null;
        try { if (window.__dshVoiceTeardown === booted) window.__dshVoiceTeardown = null; } catch { /* 无妨 */ }
        booted = null;
      };
      try { window.__dshVoiceTeardown = booted; } catch { /* 记不了就算了 */ }
      return booted;
    }

    exports.inject = ["slots"];

    function apply(ctx) {
      ctx.effect(() => boot(), "dsh-voice: 播报与悬浮按钮");
      // 聊天区选区操作：默认用我们自己那颗白色「念这段」。
      // 官方浮动条（和「引用文本」并排）那条路留作开关，默认关——
      // 之前打开后插槽没渲染出来，按钮就直接消失了。
      if (CHAT_SLOT) {
        try { registerSelectionAction(ctx); } catch { slotInteraction = false; }
      }
      ctx.effect(
        () => ctx.slots.inject("settings.section", () => ctx.slots.register(
          { name: "settings.section", id: "voice", order: 7, label: () => "语音播报" },
          VoiceSection,
        ), "dsh-voice: settings section"),
        "dsh-voice: settings section",
      );
    }

    exports.apply = apply;
    exports.VoiceSection = VoiceSection;
    // 给测试用：纯逻辑单独导出，方便在 Node 里跑（不需要真浏览器）
    exports.__internals = { cleanText, splitSpeech, collectText, loadConfig, DEFAULTS, watch, audio, config: () => cfg, setConfig: updateConfig, speakNow, speakFrom, handleParagraphClick, stopAll, pump, skipNext, skipPrev, nav, currentBlockIndex, keepHighlight, jumpToReading, chatTurns, turnOf, tick, sweepRowActions, turnTextFrom, turnBlocksFrom, blocksOf, detectTheme, parseColor, pauseAll, resumeAll, isPaused: () => paused, speaking: () => speaking, subscribeSpeaking, readingEl: () => readingEl };

    return module.exports;
  },
});
