// Aura Voice Agent Web Client
class AuraVoiceClient {
    constructor() {
        this.ws = null;
        this.audioContext = null;
        this.captureContext = null;
        this.micStream = null;
        this.workletNode = null;
        this.scriptProcessor = null;
        this.zeroGain = null;
        this.recognition = null;
        this.recognitionRunning = false;
        this.recognitionStartedAt = 0;
        this.recognitionFailCount = 0;
        this.isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent || "");
        this.isRecording = false;
        this.pendingInterimText = "";
        this.interimCommitTimer = null;
        this.lastSubmittedText = "";
        this.lastSubmittedAt = 0;
        this.lastPongAt = Date.now();

        // Audio playback & speech queue state
        this.activeSourceNodes = [];
        this.isPlayingAudio = false;
        this._lastSentPlayingState = false;
        this.playbackEpoch = 0;
        this.activeServerTurnId = 0;
        this.nextPlaybackTime = 0;
        this.isMockMode = true;
        this.speechQueue = [];
        this.isSpeakingQueueActive = false;
        this.selectedVoice = null;
        this.selectedVoiceName = this.getStoredPref("aura_browser_voice_name");
        this.fallbackBrowserVoice = null;
        this.usingCartesiaVoices = false;
        this.sessionTtsMode = null;
        this.sessionAsrMode = null;
        this._voicesPromise = null;
        this.cartesiaVoiceId = this.getStoredPref("aura_cartesia_voice_id");
        this.savedBrowserVoiceName = this.selectedVoiceName;
        this.userSelectedBrowserVoice = false;
        this.currentUtterance = null; // Strong reference to prevent V8 GC bug
        this.utteranceStartedAt = 0;
        this.audioMode = "headphones";
        this.audioUnlocked = false;

        // Keep-alive intervals
        this.heartbeatInterval = null;
        this.speechUnfreezeInterval = null;

        // DOM Elements
        this.orb = document.getElementById("orb");
        this.orbStage = document.getElementById("orbStage");
        this.statusLabel = document.getElementById("statusLabel");
        this.statusSub = document.getElementById("statusSub");
        this.statePills = document.querySelectorAll("#statePills .state-pill");
        this.btnToggle = document.getElementById("btnToggle");
        this.btnToggleLabel = this.btnToggle ? this.btnToggle.querySelector(".btn-label") : null;
        this.btnStopResponse = document.getElementById("btnStopResponse");
        this.voiceSelect = document.getElementById("voiceSelect");
        this.audioModeSelect = document.getElementById("audioModeSelect");
        this.connPill = document.getElementById("connPill");
        this.connDot = document.getElementById("connDot");
        this.connStatus = document.getElementById("connStatus");
        this.chatHistory = document.getElementById("chatHistory");
        this.textInput = document.getElementById("textInput");
        this.btnSend = document.getElementById("btnSend");
        this.vadBar = document.getElementById("vadBar");
        this.vadSegmentsEl = document.getElementById("vadSegments");
        this.vadSegments = this.vadSegmentsEl ? Array.from(this.vadSegmentsEl.querySelectorAll(".vad-seg")) : [];
        this.vadPercent = document.getElementById("vadPercent");
        this.valTurns = document.getElementById("valTurns");
        this.valTtfa = document.getElementById("valTtfa");
        this.valTtft = document.getElementById("valTtft");
        this.valBargeIn = document.getElementById("valBargeIn");
        this.valMode = document.getElementById("valMode");

        this.currentAssistantBubble = null;
        this.currentAssistantTimeEl = null;
        this.currentUserBubble = null;
        this.currentUserTimeEl = null;
        this.turnCount = 0;
        this.diagramSeq = 0;
        this.mermaidInitialized = false;
        this.diagramModal = document.getElementById("diagramModal");
        this.diagramModalBody = document.getElementById("diagramModalBody");
        this.diagramModalBackdrop = document.getElementById("diagramModalBackdrop");
        this.btnCloseDiagramModal = document.getElementById("btnCloseDiagramModal");
        this.interruptedStateTimer = null;

        this.initMermaid();
        this.initEventListeners();
        this.initVoiceSelector();
        this.loadServerVoices();
        this.initSpeechRecognition();
        this.connectWebSocket();
        this.startKeepAliveWatchdog();
    }

    getStoredPref(key) {
        try {
            return window.localStorage ? (window.localStorage.getItem(key) || "") : "";
        } catch (e) {
            return "";
        }
    }

    setStoredPref(key, value) {
        try {
            if (window.localStorage) {
                window.localStorage.setItem(key, value || "");
            }
        } catch (e) {}
    }

    flashStatusSub(message) {
        if (!this.statusSub) return;
        this.statusSub.textContent = message;
        if (this.flashStatusTimer) clearTimeout(this.flashStatusTimer);
        this.flashStatusTimer = setTimeout(() => {
            if (this.orbStage) {
                const state = this.orbStage.getAttribute("data-orb-state") || "ready";
                this.setOrbState(state);
            }
        }, 2200);
    }

    initEventListeners() {
        this.btnToggle.addEventListener("click", () => this.toggleMicrophone());
        if (this.btnStopResponse) {
            this.btnStopResponse.addEventListener("click", () => this.stopResponse());
        }
        this.orb.addEventListener("click", () => this.toggleMicrophone());
        this.btnSend.addEventListener("click", () => this.sendTextMessage());
        this.textInput.addEventListener("keydown", (e) => {
            if (e.key === "Enter") this.sendTextMessage();
        });
        if (this.audioModeSelect) {
            this.audioModeSelect.value = "headphones";
            this.audioModeSelect.addEventListener("change", (e) => {
                this.audioMode = e.target.value;
            });
        }
        if (this.btnCloseDiagramModal) {
            this.btnCloseDiagramModal.addEventListener("click", () => this.closeDiagramModal());
        }
        if (this.diagramModalBackdrop) {
            this.diagramModalBackdrop.addEventListener("click", () => this.closeDiagramModal());
        }
        document.addEventListener("keydown", (e) => {
            if (e.key === "Escape" && this.diagramModal && !this.diagramModal.hidden) {
                this.closeDiagramModal();
            }
        });
        document.addEventListener("touchstart", () => {
            this.unlockAudioPlayback();
        }, { once: true, passive: true });
    }

    initMermaid() {
        if (this.mermaidInitialized || typeof window.mermaid === "undefined") return;
        try {
            window.mermaid.initialize({
                startOnLoad: false,
                securityLevel: "strict",
                theme: "base",
                themeVariables: {
                    darkMode: true,
                    background: "#050507",
                    primaryColor: "#141418",
                    primaryTextColor: "#F4F4F5",
                    primaryBorderColor: "#38BDF8",
                    secondaryColor: "#1C1C21",
                    secondaryTextColor: "#E4E4E7",
                    secondaryBorderColor: "#818CF8",
                    tertiaryColor: "#0A0A0C",
                    lineColor: "#71717A",
                    textColor: "#D4D4D8",
                    fontFamily: "Inter, system-ui, sans-serif",
                    fontSize: "13px"
                }
            });
            this.mermaidInitialized = true;
        } catch (err) {
            console.warn("Mermaid initialization skipped:", err);
        }
    }

    setOrbState(state, statusText) {
        const subMap = {
            ready: "Barge-in detection armed on Silero VAD v5",
            listening: "Streaming 16kHz PCM frames to Deepgram Live ASR",
            thinking: "Llama 3 sentence boundary buffer active",
            speaking: this.audioMode === "speakers"
                ? "Speaker output active (echo gating enabled)"
                : "Interrupt anytime to trigger full-duplex barge-in",
            interrupted: "TTS buffer flushed; listening for new input"
        };

        if (this.interruptedStateTimer) {
            clearTimeout(this.interruptedStateTimer);
            this.interruptedStateTimer = null;
        }

        if (this.orbStage) {
            this.orbStage.setAttribute("data-orb-state", state);
        }
        if (this.orb) {
            this.orb.classList.toggle("speaking", state === "speaking");
            this.orb.classList.toggle("interrupted", state === "interrupted");
        }
        if (this.statePills && this.statePills.length > 0) {
            this.statePills.forEach((pill) => {
                pill.classList.toggle("active", pill.getAttribute("data-state") === state);
            });
        }
        if (statusText && this.statusLabel) {
            this.statusLabel.textContent = statusText;
        }
        if (this.statusSub && subMap[state]) {
            this.statusSub.textContent = subMap[state];
        }

        if (state === "interrupted") {
            this.interruptedStateTimer = setTimeout(() => {
                if (this.orbStage && this.orbStage.getAttribute("data-orb-state") === "interrupted") {
                    const nextState = this.isRecording ? "listening" : "ready";
                    const nextLabel = this.isRecording ? "Listening... Speak naturally" : "Ready - Click to Talk";
                    this.setOrbState(nextState, nextLabel);
                }
            }, 650);
        }
    }

    setToggleButtonRecording(recording) {
        const label = recording ? "Stop Microphone" : "Start Microphone";
        if (this.btnToggleLabel) {
            this.btnToggleLabel.textContent = label;
        } else if (this.btnToggle) {
            this.btnToggle.textContent = label;
        }
        if (this.btnToggle) {
            this.btnToggle.classList.toggle("btn-danger", recording);
            this.btnToggle.classList.toggle("btn-primary", !recording);
        }
    }

    updateVadMeter(speechProb) {
        const pct = Math.max(0, Math.min(100, Math.round((speechProb || 0) * 100)));
        if (this.vadBar) this.vadBar.style.width = `${pct}%`;
        if (this.vadPercent) this.vadPercent.textContent = `${pct}%`;
        if (this.vadSegmentsEl) {
            this.vadSegmentsEl.setAttribute("aria-valuenow", String(pct));
        }
        if (this.vadSegments && this.vadSegments.length > 0) {
            const activeCount = pct > 0 ? Math.max(1, Math.round((pct / 100) * this.vadSegments.length)) : 0;
            for (let i = 0; i < this.vadSegments.length; i++) {
                this.vadSegments[i].classList.toggle("active", i < activeCount);
            }
        }
    }

    formatTimestamp() {
        return new Date().toLocaleTimeString([], {
            hour12: false,
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit"
        });
    }

    incrementTurnCount() {
        this.turnCount += 1;
        if (this.valTurns) {
            this.valTurns.textContent = `${this.turnCount} ${this.turnCount === 1 ? "turn" : "turns"}`;
        }
    }

    initVoiceSelector() {
        this.populateBrowserVoices = () => {
            if (!("speechSynthesis" in window)) return;
            const voices = window.speechSynthesis.getVoices() || [];
            const englishVoices = voices.filter((v) => v.lang && v.lang.startsWith("en"));

            // Sort reliable local OS voices before remote browser voices
            englishVoices.sort((a, b) => Number(Boolean(b.localService)) - Number(Boolean(a.localService)));

            let bestLocalVoice = null;
            let firstLocalEnglish = null;
            englishVoices.forEach((v) => {
                const isPreferredName =
                    v.name.includes("Natural") ||
                    v.name.includes("Jenny") ||
                    v.name.includes("Aria") ||
                    v.name.includes("Samantha") ||
                    v.name.includes("Zira") ||
                    v.name.includes("David") ||
                    v.name.includes("Daniel");
                if (v.localService) {
                    if (!firstLocalEnglish) firstLocalEnglish = v;
                    if (!bestLocalVoice && isPreferredName) bestLocalVoice = v;
                }
            });
            this.fallbackBrowserVoice = bestLocalVoice || firstLocalEnglish || null;

            // If Production Cartesia voices are active, keep the dropdown populated with Cartesia voices
            if (this.usingCartesiaVoices || !this.voiceSelect) return;

            const currentVal = this.userSelectedBrowserVoice
                ? this.voiceSelect.value
                : (this.savedBrowserVoiceName || "");

            this.voiceSelect.innerHTML = "";
            const defaultOpt = document.createElement("option");
            defaultOpt.value = "";
            defaultOpt.textContent = "System Default Voice (Auto)";
            this.voiceSelect.appendChild(defaultOpt);

            englishVoices.forEach((v) => {
                const opt = document.createElement("option");
                opt.value = v.name;
                opt.textContent = v.localService
                    ? `${v.name} (${v.lang})`
                    : `${v.name} (${v.lang}, Cloud)`;
                this.voiceSelect.appendChild(opt);
            });

            const preserved = currentVal ? englishVoices.find((v) => v.name === currentVal) : null;
            const chosen = preserved || bestLocalVoice || firstLocalEnglish || null;
            if (chosen) {
                this.voiceSelect.value = chosen.name;
                this.selectedVoice = chosen;
            } else {
                this.voiceSelect.value = "";
                this.selectedVoice = null;
            }
        };

        this.populateBrowserVoices();
        if ("speechSynthesis" in window && speechSynthesis.onvoiceschanged !== undefined) {
            speechSynthesis.onvoiceschanged = () => this.populateBrowserVoices();
        }

        if (this.voiceSelect) {
            this.voiceSelect.addEventListener("change", () => {
                const val = this.voiceSelect.value;
                if (this.usingCartesiaVoices) {
                    this.cartesiaVoiceId = val;
                    this.setStoredPref("aura_cartesia_voice_id", val);
                    this.sendVoicePreference();
                    const chosenOption = this.voiceSelect.options[this.voiceSelect.selectedIndex];
                    const voiceLabel = chosenOption ? chosenOption.textContent : "selected voice";
                    this.flashStatusSub(`Cartesia voice switched to ${voiceLabel}`);
                } else {
                    this.userSelectedBrowserVoice = true;
                    this.selectedVoiceName = val;
                    this.setStoredPref("aura_browser_voice_name", val);
                    const voices = ("speechSynthesis" in window) ? window.speechSynthesis.getVoices() : [];
                    this.selectedVoice = voices.find((v) => v.name === val) || null;
                    const voiceLabel = this.selectedVoice ? this.selectedVoice.name : "System Default Voice (Auto)";
                    this.flashStatusSub(`Voice switched to ${voiceLabel}`);
                }
            });
        }
    }

    async loadServerVoices() {
        if (this._voicesPromise) return this._voicesPromise;

        this._voicesPromise = (async () => {
            try {
                const resp = await fetch("/api/voices");
                if (!resp.ok) return;
                const data = await resp.json();

                // Respect live WebSocket session mode: do not show Cartesia voices if WS fell back to mock
                const liveMode = this.sessionTtsMode || data.tts_mode;
                if (liveMode === "cartesia" && data.tts_mode === "cartesia" && Array.isArray(data.voices) && data.voices.length > 0 && this.voiceSelect) {
                    this.usingCartesiaVoices = true;

                    this.voiceSelect.innerHTML = "";
                    data.voices.forEach((v) => {
                        const opt = document.createElement("option");
                        opt.value = v.id;
                        opt.textContent = v.gender ? `${v.name} (${v.gender})` : v.name;
                        if (v.description) opt.title = v.description;
                        this.voiceSelect.appendChild(opt);
                    });

                    const validSaved = this.cartesiaVoiceId && data.voices.some((v) => v.id === this.cartesiaVoiceId);
                    const chosenId = validSaved
                        ? this.cartesiaVoiceId
                        : (data.default_voice_id || data.voices[0].id);

                    this.cartesiaVoiceId = chosenId;
                    this.voiceSelect.value = chosenId;
                    this.sendVoicePreference();
                } else {
                    this.usingCartesiaVoices = false;
                    if (this.populateBrowserVoices) this.populateBrowserVoices();
                }
            } catch (err) {
                console.warn("Could not load server voice catalog:", err);
            } finally {
                this._voicesPromise = null;
            }
        })();

        return this._voicesPromise;
    }

    sendVoicePreference() {
        if (this.usingCartesiaVoices && this.cartesiaVoiceId && this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({
                type: "set_voice",
                voice_id: this.cartesiaVoiceId
            }));
        }
    }

    initSpeechRecognition() {
        const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SpeechRec) return;

        try {
            if (this.recognition) {
                this.recognition.onresult = null;
                this.recognition.onerror = null;
                this.recognition.onend = null;
                this.recognition.onstart = null;
                try { this.recognition.abort(); } catch (e) {}
            }
        } catch (e) {}

        this.recognition = new SpeechRec();
        this.recognition.continuous = true;
        this.recognition.interimResults = true;
        this.recognition.lang = "en-US";

        this.recognition.onstart = () => {
            this.recognitionRunning = true;
            this.recognitionStartedAt = Date.now();
            this.recognitionFailCount = 0;
        };

        const commitFinalTranscript = (text) => {
            const clean = (text || "").trim();
            if (!clean) return;

            this.pendingInterimText = "";
            if (this.interimCommitTimer) {
                clearTimeout(this.interimCommitTimer);
                this.interimCommitTimer = null;
            }

            // Deduplicate rapid double-commits for the same utterance
            const now = Date.now();
            if (clean === this.lastSubmittedText && (now - this.lastSubmittedAt) < 4000) {
                this.renderUserMessage(clean, true);
                return;
            }
            this.lastSubmittedText = clean;
            this.lastSubmittedAt = now;

            this.renderUserMessage(clean, true);
            this.setOrbState("thinking", "Thinking...");
            if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                this.ws.send(JSON.stringify({
                    type: "client_transcript",
                    text: clean,
                    is_final: true
                }));
            }
        };

        this.recognition.onresult = (event) => {
            let interim = "";
            let final = "";

            for (let i = event.resultIndex; i < event.results.length; ++i) {
                if (event.results[i].isFinal) {
                    final += event.results[i][0].transcript;
                } else {
                    interim += event.results[i][0].transcript;
                }
            }

            const spokenText = (final || interim).trim();
            const isDelayedEchoOfLastTurn =
                spokenText &&
                spokenText === this.lastSubmittedText &&
                (Date.now() - this.lastSubmittedAt) < 4000;

            if (isDelayedEchoOfLastTurn) {
                return;
            }

            // Automatic Voice Barge-in
            if (spokenText && (this.isPlayingAudio || ("speechSynthesis" in window && window.speechSynthesis.speaking))) {
                console.log("⚡ User speech detected -> Automatic Voice Barge-in!");
                this.flushAudioPlayback();
                this.handleBargeInInterruption({ barge_in_count: parseInt(this.valBargeIn.textContent || "0") + 1 });
                if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                    this.ws.send(JSON.stringify({ type: "barge_in_interrupt" }));
                }
            }

            if (interim) {
                this.pendingInterimText = interim.trim();
                this.renderUserMessage(interim, false);
                if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                    this.ws.send(JSON.stringify({
                        type: "client_transcript",
                        text: interim,
                        is_final: false
                    }));
                }

                // Fallback: if Chrome stalls on interim without firing isFinal after 1.6s of silence, commit it
                if (this.interimCommitTimer) clearTimeout(this.interimCommitTimer);
                this.interimCommitTimer = setTimeout(() => {
                    if (this.pendingInterimText && this.isRecording && !this.isPlayingAudio) {
                        console.log("Committing stalled interim transcript:", this.pendingInterimText);
                        commitFinalTranscript(this.pendingInterimText);
                    }
                }, 1600);
            }

            if (final) {
                commitFinalTranscript(final);
            }
        };

        this.recognition.onerror = (e) => {
            if (e.error !== "no-speech" && e.error !== "aborted") {
                console.warn("Speech recognition notice:", e.error);
            }
            if (e.error === "network" || e.error === "audio-capture" || e.error === "service-not-allowed") {
                this.recognitionRunning = false;
                this.recognitionFailCount += 1;
                // Avoid Android Chrome microphone beep-loop if OS blocks simultaneous SpeechRecognition
                if (this.recognitionFailCount > (this.isMobile ? 2 : 6) || this.sessionAsrMode === "deepgram") {
                    return;
                }
                if (this.isRecording && !(this.audioMode === "speakers" && this.isPlayingAudio)) {
                    setTimeout(() => {
                        this.initSpeechRecognition();
                        this.safeStartRecognition();
                    }, 800);
                }
            }
        };

        this.recognition.onend = () => {
            this.recognitionRunning = false;
            // If Chrome closed recognition while an interim transcript wasn't finalized yet, commit it!
            if (this.pendingInterimText && this.isRecording) {
                commitFinalTranscript(this.pendingInterimText);
            }
            if (this.sessionAsrMode === "deepgram") {
                return;
            }
            // Do not fight echo-gating while Aura is speaking on laptop speakers
            if (this.isRecording && !(this.audioMode === "speakers" && this.isPlayingAudio)) {
                setTimeout(() => {
                    this.safeStartRecognition();
                }, this.isMobile ? 400 : 150);
            }
        };
    }

    safeStartRecognition() {
        // When Deepgram live ASR is active, skip browser SpeechRecognition to avoid Android/iOS mic conflicts
        if (this.sessionAsrMode === "deepgram") return;
        if (!this.isRecording || !this.recognition || this.recognitionRunning) return;
        if (this.recognitionFailCount > (this.isMobile ? 2 : 6)) return;
        try {
            this.recognition.start();
        } catch (e) {
            // If already started or transitioning, re-instantiate cleanly
            try {
                this.initSpeechRecognition();
                this.recognition.start();
            } catch (err) {}
        }
    }

    startKeepAliveWatchdog() {
        // 1. WebSocket keep-alive ping every 10s + silent-disconnect detection
        setInterval(() => {
            if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                if (Date.now() - this.lastPongAt > 25000) {
                    console.warn("WebSocket pong timeout — forcing clean reconnect...");
                    try { this.ws.close(); } catch (e) {}
                    return;
                }
                this.ws.send(JSON.stringify({ type: "ping" }));
            }
        }, 10000);

        // 2. Speech recognition & playback deadlock watchdog (every 2s)
        setInterval(() => {
            // Heal stuck isPlayingAudio state if all synthesis/AudioBuffers actually finished
            if (this.isPlayingAudio && !this.isSpeakingQueueActive && this.speechQueue.length === 0) {
                const noSpeechActive = !("speechSynthesis" in window) || !window.speechSynthesis.speaking;
                const noBuffersActive = this.activeSourceNodes.length === 0 ||
                    (this.audioContext && this.audioContext.currentTime > this.nextPlaybackTime + 1.5);
                if (noSpeechActive && noBuffersActive) {
                    this.activeSourceNodes = [];
                    this.setPlaybackState(false);
                    this.setOrbState(
                        this.isRecording ? "listening" : "ready",
                        this.isRecording ? "Listening... Speak naturally" : "Ready - Click to Talk"
                    );
                }
            }

            if (this.isRecording && !this.isPlayingAudio && !this.recognitionRunning) {
                this.safeStartRecognition();
            }

            // Proactively refresh Chrome SpeechRecognition every 45s while idle so it never hits 60s silent freeze
            if (
                this.isRecording &&
                this.recognitionRunning &&
                !this.isPlayingAudio &&
                !this.pendingInterimText &&
                this.recognitionStartedAt > 0 &&
                (Date.now() - this.recognitionStartedAt) > 45000
            ) {
                console.log("Proactive SpeechRecognition refresh to avoid Chrome 60s freeze");
                try { this.recognition.stop(); } catch (e) {}
            }
        }, 2000);

        // 3. SpeechSynthesis unfreeze timer (only for long local-voice utterances > 10s;
        // calling pause/resume early breaks Chrome remote Google voices & mobile TTS)
        setInterval(() => {
            if (
                window.speechSynthesis &&
                window.speechSynthesis.speaking &&
                this.utteranceStartedAt > 0 &&
                Date.now() - this.utteranceStartedAt > 10000
            ) {
                const activeVoice = this.currentUtterance ? this.currentUtterance.voice : null;
                if (!activeVoice || activeVoice.localService) {
                    window.speechSynthesis.pause();
                    window.speechSynthesis.resume();
                }
            }
        }, 4000);
    }

    connectWebSocket() {
        const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
        const wsUrl = `${protocol}//${window.location.host}/ws/chat`;

        this.ws = new WebSocket(wsUrl);
        this.ws.binaryType = "arraybuffer";

        this.ws.onopen = () => {
            this.lastPongAt = Date.now();
            this.connDot.classList.add("connected");
            if (this.connPill) this.connPill.classList.add("is-connected");
            this.connStatus.textContent = "Connected";
            this.setOrbState(
                this.isRecording ? "listening" : "ready",
                this.isRecording ? "Listening... Speak naturally" : "Ready - Click to Talk"
            );
            this.sendVoicePreference();
        };

        this.ws.onmessage = async (event) => {
            this.lastPongAt = Date.now();
            if (event.data instanceof ArrayBuffer) {
                this.queueAudioChunk(event.data);
            } else {
                try {
                    const msg = JSON.parse(event.data);
                    this.handleControlMessage(msg);
                } catch (e) {
                    console.error("Failed to parse control frame:", e);
                }
            }
        };

        this.ws.onclose = () => {
            this.connDot.classList.remove("connected");
            if (this.connPill) this.connPill.classList.remove("is-connected");
            this.connStatus.textContent = "Disconnected";
            this.statusLabel.textContent = "Reconnecting...";
            setTimeout(() => this.connectWebSocket(), 2000);
        };
    }

    handleControlMessage(msg) {
        switch (msg.type) {
            case "connected":
                console.log("Aura connected modes:", msg.modes);
                if (msg.modes && msg.modes.tts_error) {
                    console.warn("Cartesia WS fallback note:", msg.modes.tts_error);
                }
                this.sessionTtsMode = (msg.modes && msg.modes.tts_mode) || "mock";
                this.sessionAsrMode = (msg.modes && msg.modes.asr_mode) || "mock";
                if (this.sessionAsrMode === "deepgram" && this.recognition && this.recognitionRunning) {
                    try { this.recognition.stop(); } catch (e) {}
                }
                if (this.valMode) {
                    const modes = msg.modes || {};
                    this.isMockMode = (modes.tts_mode === "mock");
                    this.valMode.textContent = this.isMockMode ? "Simulation" : "Production";
                }
                if (this.sessionTtsMode === "cartesia") {
                    if (!this.usingCartesiaVoices) {
                        this.loadServerVoices();
                    } else {
                        this.sendVoicePreference();
                    }
                } else {
                    this.usingCartesiaVoices = false;
                    if (this.populateBrowserVoices) this.populateBrowserVoices();
                }
                break;

            case "voice_updated":
                console.log("Backend TTS voice updated:", msg.voice_id);
                break;

            case "turn_start":
                if (msg.turn_id && msg.turn_id > this.activeServerTurnId) {
                    this.activeServerTurnId = msg.turn_id;
                    this.flushAudioPlayback();
                    this.finalizeOpenAssistantBubble();
                }
                break;

            case "flush_audio":
                this.flushAudioPlayback();
                this.finalizeOpenAssistantBubble();
                break;

            case "tts_mode_changed":
                this.sessionTtsMode = msg.tts_mode || "mock";
                this.isMockMode = (this.sessionTtsMode === "mock");
                if (this.valMode) {
                    this.valMode.textContent = this.isMockMode ? "Simulation" : "Production";
                }
                if (this.isMockMode) {
                    this.usingCartesiaVoices = false;
                    if (this.populateBrowserVoices) this.populateBrowserVoices();
                    if (msg.tts_error) {
                        console.warn("TTS switched to browser fallback:", msg.tts_error);
                    }
                }
                break;

            case "vad_activity":
                this.updateVadMeter(msg.speech_prob);
                if (msg.is_speaking && !this.isPlayingAudio) {
                    this.setOrbState("listening", "Listening to you...");
                }
                break;

            case "user_transcript":
                this.renderUserMessage(msg.text, msg.is_final);
                break;

            case "assistant_transcript":
                if (msg.turn_id && this.activeServerTurnId && msg.turn_id < this.activeServerTurnId) {
                    break;
                }
                this.renderAssistantMessage(msg.text, msg.is_final);
                break;

            case "speak_sentence":
                if (msg.turn_id && this.activeServerTurnId && msg.turn_id < this.activeServerTurnId) {
                    break;
                }
                console.log("TTS browser speech_sentence:", msg.text);
                this.speakNaturalVoice(msg.text);
                break;

            case "metric_ttfa":
                if (this.valTtfa) {
                    this.valTtfa.textContent = `${msg.ttfa_ms}ms`;
                }
                break;

            case "metric_ttft":
                if (this.valTtft) {
                    this.valTtft.textContent = `${msg.ttft_ms}ms`;
                }
                break;

            case "interrupt":
                this.handleBargeInInterruption(msg);
                break;

            case "pong":
                this.lastPongAt = Date.now();
                break;
        }
    }

    setPlaybackState(isPlaying) {
        const nextState = Boolean(isPlaying);
        this.isPlayingAudio = nextState;
        if (this._lastSentPlayingState !== nextState && this.ws && this.ws.readyState === WebSocket.OPEN) {
            this._lastSentPlayingState = nextState;
            this.ws.send(JSON.stringify({
                type: "playback_state",
                is_playing: nextState
            }));
        }
    }

    finalizeOpenAssistantBubble() {
        if (this.currentAssistantBubble) {
            this.currentAssistantBubble.classList.remove("partial");
            this.currentAssistantBubble = null;
            this.currentAssistantTimeEl = null;
        }
    }

    speakNaturalVoice(text) {
        if (!("speechSynthesis" in window)) return;

        const clean = text.replace(/[*#_`~>\[\]]/g, "").replace(/\n+/g, " ").trim();
        if (!clean) return;

        this.speechQueue.push(clean);
        this.processSpeechQueue();
    }

    processSpeechQueue() {
        if (this.isSpeakingQueueActive || this.speechQueue.length === 0) return;

        const myEpoch = this.playbackEpoch;
        const text = this.speechQueue.shift();
        this.isSpeakingQueueActive = true;
        this.setPlaybackState(true);
        this.setOrbState(
            "speaking",
            this.audioMode === "speakers" ? "Aura speaking..." : "Aura speaking... (Speak to interrupt)"
        );

        if (this.audioMode === "speakers" && this.recognition && this.recognitionRunning) {
            try { this.recognition.stop(); } catch (e) {}
        }

        const speakAttempt = (useDefaultVoice) => {
            if (myEpoch !== this.playbackEpoch) return;

            if ("speechSynthesis" in window) {
                window.speechSynthesis.resume();
            }

            const voices = ("speechSynthesis" in window) ? window.speechSynthesis.getVoices() : [];
            let activeVoice = null;
            if (!useDefaultVoice) {
                if (this.usingCartesiaVoices) {
                    activeVoice = this.fallbackBrowserVoice;
                } else {
                    const targetName = this.selectedVoiceName || (this.selectedVoice ? this.selectedVoice.name : "");
                    activeVoice = (targetName && voices.find((v) => v.name === targetName)) || this.selectedVoice || null;
                }
            }

            const utterance = new SpeechSynthesisUtterance(text);
            utterance.rate = (!activeVoice || activeVoice.localService) ? 1.05 : 1.0;
            utterance.pitch = 1.0;
            utterance.volume = 1.0;

            // Store strong root reference to prevent Chromium Bug #679437 garbage-collection freeze!
            this.currentUtterance = utterance;
            this.utteranceStartedAt = Date.now();
            window._activeUtterance = utterance;

            if (!useDefaultVoice && activeVoice) {
                utterance.voice = activeVoice;
                if (activeVoice.lang) utterance.lang = activeVoice.lang;
            }

            let completed = false;
            const failsafeMs = Math.max(8000, text.length * 90);
            const failsafeTimer = setTimeout(() => {
                if (!completed) completeUtterance();
            }, failsafeMs);

            const completeUtterance = () => {
                if (completed) return;
                completed = true;
                clearTimeout(failsafeTimer);
                if (myEpoch !== this.playbackEpoch) return;

                this.isSpeakingQueueActive = false;
                this.currentUtterance = null;
                this.utteranceStartedAt = 0;
                window._activeUtterance = null;

                if (this.speechQueue.length > 0) {
                    this.processSpeechQueue();
                } else {
                    this.setPlaybackState(false);
                    this.setOrbState(
                        this.isRecording ? "listening" : "ready",
                        this.isRecording ? "Listening... Speak naturally" : "Ready - Click to Talk"
                    );
                    if (this.isRecording) {
                        const resumeDelay = this.audioMode === "speakers" ? 350 : 0;
                        setTimeout(() => this.safeStartRecognition(), resumeDelay);
                    }
                }
            };

            utterance.onend = completeUtterance;
            utterance.onerror = (err) => {
                if (completed || myEpoch !== this.playbackEpoch) return;
                const errType = err && err.error ? String(err.error) : "";
                // Never resurrect cancelled speech when barge-in or turn switch calls speechSynthesis.cancel()
                if (errType === "interrupted" || errType === "canceled") {
                    completed = true;
                    clearTimeout(failsafeTimer);
                    return;
                }
                console.warn("SpeechSynthesis error:", errType || err);
                // If custom/remote browser voice failed, retry once with OS default without erasing selection
                if (!useDefaultVoice && utterance.voice) {
                    completed = true;
                    clearTimeout(failsafeTimer);
                    speakAttempt(true);
                    return;
                }
                completeUtterance();
            };

            window.speechSynthesis.speak(utterance);
        };

        speakAttempt(false);
    }

    handleBargeInInterruption(msg) {
        console.warn("⚡ AUTOMATIC BARGE-IN: User speech interrupted playback!");
        this.flushAudioPlayback();
        this.finalizeOpenAssistantBubble();
        this.setOrbState("interrupted", "Interrupted! Listening to your voice...");

        if (this.valBargeIn && msg.barge_in_count) {
            this.valBargeIn.textContent = msg.barge_in_count;
        }

        if (this.isRecording) {
            this.safeStartRecognition();
        }
    }

    ensureAudioContext() {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;

        if (!this.audioContext) {
            try {
                this.audioContext = new AudioCtx({ sampleRate: 16000 });
            } catch (e) {
                this.audioContext = new AudioCtx();
            }
        }
        if (this.audioContext && this.audioContext.state === "suspended") {
            this.audioContext.resume().catch(() => {});
        }
        return this.audioContext;
    }

    downsampleTo16kPCM(inputData, inRate) {
        const targetRate = 16000;
        if (!inRate || inRate === targetRate) {
            const pcmData = new Int16Array(inputData.length);
            for (let i = 0; i < inputData.length; i++) {
                const s = Math.max(-1, Math.min(1, inputData[i]));
                pcmData[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
            }
            return pcmData.buffer;
        }
        const ratio = inRate / targetRate;
        const outLen = Math.max(1, Math.floor(inputData.length / ratio));
        const pcmData = new Int16Array(outLen);
        for (let i = 0; i < outLen; i++) {
            const pos = i * ratio;
            const i0 = Math.floor(pos);
            const i1 = Math.min(i0 + 1, inputData.length - 1);
            const frac = pos - i0;
            const sample = inputData[i0] + (inputData[i1] - inputData[i0]) * frac;
            const s = Math.max(-1, Math.min(1, sample));
            pcmData[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
        }
        return pcmData.buffer;
    }

    unlockAudioPlayback() {
        try {
            this.ensureAudioContext();
        } catch (e) {}

        if ("speechSynthesis" in window) {
            try {
                window.speechSynthesis.resume();
                // Prime speechSynthesis once synchronously inside a user gesture for Safari/mobile Chrome
                if (!this.audioUnlocked && !this.isPlayingAudio) {
                    const primer = new SpeechSynthesisUtterance(" ");
                    primer.volume = 0;
                    window.speechSynthesis.speak(primer);
                }
            } catch (e) {}
        }
        this.audioUnlocked = true;
    }

    stopResponse() {
        this.unlockAudioPlayback();
        console.warn("🛑 MANUAL STOP RESPONSE clicked by user.");
        this.flushAudioPlayback();
        this.finalizeOpenAssistantBubble();
        this.setOrbState("interrupted", "Response stopped. Listening...");

        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({ type: "barge_in_interrupt" }));
        }

        const currentCount = parseInt(this.valBargeIn ? this.valBargeIn.textContent : "0") || 0;
        if (this.valBargeIn) {
            this.valBargeIn.textContent = currentCount + 1;
        }

        if (this.isRecording) {
            this.safeStartRecognition();
        }
    }

    async toggleMicrophone() {
        if (this.isRecording) {
            this.stopMicrophone();
        } else {
            await this.startMicrophone();
        }
    }

    async startMicrophone() {
        try {
            if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
                this.setOrbState("ready", "Microphone requires HTTPS");
                this.flashStatusSub("Open this site over HTTPS so your mobile browser allows microphone access.");
                return;
            }

            // Unlock audio synchronously inside tap gesture before awaiting mic permission
            this.unlockAudioPlayback();

            try {
                this.micStream = await navigator.mediaDevices.getUserMedia({
                    audio: {
                        channelCount: { ideal: 1 },
                        sampleRate: { ideal: 16000 },
                        echoCancellation: true,
                        noiseSuppression: true,
                        autoGainControl: true
                    }
                });
            } catch (constraintErr) {
                this.micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
            }

            // Use native-rate captureContext on mobile/Safari if 16kHz context mismatches hardware stream
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            this.captureContext = new AudioCtx();
            if (this.captureContext.state === "suspended") {
                await this.captureContext.resume();
            }
            const source = this.captureContext.createMediaStreamSource(this.micStream);

            this.zeroGain = this.captureContext.createGain();
            this.zeroGain.gain.value = 0.0;

            try {
                await this.captureContext.audioWorklet.addModule("/static/pcm-processor.js?v=20261222j");
                this.workletNode = new AudioWorkletNode(this.captureContext, "pcm-processor");
                this.workletNode.port.onmessage = (e) => {
                    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                        this.ws.send(e.data);
                    }
                };
                source.connect(this.workletNode);
                this.workletNode.connect(this.zeroGain);
                this.zeroGain.connect(this.captureContext.destination);
            } catch (workletErr) {
                const captureRate = this.captureContext.sampleRate;
                this.scriptProcessor = this.captureContext.createScriptProcessor(2048, 1, 1);
                this.scriptProcessor.onaudioprocess = (e) => {
                    const inputData = e.inputBuffer.getChannelData(0);
                    const pcmBuf = this.downsampleTo16kPCM(inputData, captureRate);
                    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                        this.ws.send(pcmBuf);
                    }
                };
                source.connect(this.scriptProcessor);
                this.scriptProcessor.connect(this.zeroGain);
                this.zeroGain.connect(this.captureContext.destination);
            }

            this.isRecording = true;
            this.recognitionFailCount = 0;
            this.safeStartRecognition();

            this.setToggleButtonRecording(true);
            this.setOrbState("listening", "Listening... Speak naturally");
        } catch (err) {
            console.error("Microphone access error:", err);
            this.setOrbState("ready", "Microphone unavailable");
            this.flashStatusSub("Allow microphone permission in browser settings, or type below.");
        }
    }

    stopMicrophone() {
        if (this.micStream) {
            this.micStream.getTracks().forEach(track => track.stop());
            this.micStream = null;
        }
        if (this.workletNode) {
            this.workletNode.disconnect();
            this.workletNode = null;
        }
        if (this.scriptProcessor) {
            this.scriptProcessor.disconnect();
            this.scriptProcessor = null;
        }
        if (this.captureContext) {
            try { this.captureContext.close(); } catch (e) {}
            this.captureContext = null;
        }
        if (this.recognition) {
            try { this.recognition.stop(); } catch (e) {}
        }
        this.isRecording = false;
        this.recognitionRunning = false;
        this.setToggleButtonRecording(false);
        this.updateVadMeter(0);
        this.setOrbState("ready", "Microphone paused");
    }

    queueAudioChunk(arrayBuffer) {
        if (!this.ensureAudioContext()) return;

        const evenLen = arrayBuffer.byteLength - (arrayBuffer.byteLength % 2);
        if (evenLen <= 0) return;

        const int16 = new Int16Array(arrayBuffer, 0, evenLen / 2);
        const float32 = new Float32Array(int16.length);
        for (let i = 0; i < int16.length; i++) {
            float32[i] = int16[i] / 32768.0;
        }

        const audioBuffer = this.audioContext.createBuffer(1, float32.length, 16000);
        audioBuffer.getChannelData(0).set(float32);

        this.playBuffer(audioBuffer);
    }

    playBuffer(audioBuffer) {
        if (this.audioContext.state === "suspended") {
            this.audioContext.resume();
        }

        const source = this.audioContext.createBufferSource();
        source.buffer = audioBuffer;
        source.connect(this.audioContext.destination);

        const currentTime = this.audioContext.currentTime;
        const startTime = Math.max(currentTime, this.nextPlaybackTime);
        source.start(startTime);
        this.nextPlaybackTime = startTime + audioBuffer.duration;

        this.activeSourceNodes.push(source);
        this.setPlaybackState(true);
        this.setOrbState("speaking", "Aura speaking...");

        if (this.audioMode === "speakers" && this.recognition && this.recognitionRunning) {
            try { this.recognition.stop(); } catch (e) {}
        }

        const myEpoch = this.playbackEpoch;
        source.onended = () => {
            const idx = this.activeSourceNodes.indexOf(source);
            if (idx > -1) this.activeSourceNodes.splice(idx, 1);
            if (myEpoch !== this.playbackEpoch) return;
            if (this.activeSourceNodes.length === 0) {
                this.setPlaybackState(false);
                this.setOrbState(
                    this.isRecording ? "listening" : "ready",
                    this.isRecording ? "Listening... Speak naturally" : "Ready - Click to Talk"
                );
                if (this.isRecording && this.audioMode === "speakers") {
                    setTimeout(() => this.safeStartRecognition(), 350);
                }
            }
        };
    }

    flushAudioPlayback() {
        this.playbackEpoch += 1;
        this.speechQueue = [];
        this.isSpeakingQueueActive = false;
        this.currentUtterance = null;
        this.utteranceStartedAt = 0;
        window._activeUtterance = null;

        if ("speechSynthesis" in window) {
            window.speechSynthesis.cancel();
        }

        for (const source of this.activeSourceNodes) {
            try {
                source.stop();
                source.disconnect();
            } catch (e) {}
        }
        this.activeSourceNodes = [];
        this.nextPlaybackTime = 0;
        this.setPlaybackState(false);
    }

    renderUserMessage(text, isFinal) {
        if (!this.currentUserBubble) {
            const row = document.createElement("div");
            row.className = "message-row is-user";
            row.innerHTML = `
                <div class="message-meta">
                    <div class="message-role user">
                        <span class="role-dot"></span>
                        <span>You</span>
                    </div>
                    <span class="message-time tabular-nums">${this.formatTimestamp()}</span>
                </div>
                <div class="message-bubble ${isFinal ? '' : 'partial'}"></div>
            `;
            this.chatHistory.appendChild(row);
            this.currentUserBubble = row.querySelector(".message-bubble");
            this.currentUserTimeEl = row.querySelector(".message-time");
        }

        this.currentUserBubble.textContent = text;
        if (isFinal) {
            this.currentUserBubble.classList.remove("partial");
            if (this.currentUserTimeEl) {
                this.currentUserTimeEl.textContent = this.formatTimestamp();
            }
            this.currentUserBubble = null;
            this.currentUserTimeEl = null;
            this.incrementTurnCount();
        }
        this.chatHistory.scrollTop = this.chatHistory.scrollHeight;
    }

    renderAssistantMessage(text, isFinal) {
        if (!this.currentAssistantBubble) {
            const row = document.createElement("div");
            row.className = "message-row";
            row.innerHTML = `
                <div class="message-meta">
                    <div class="message-role assistant">
                        <span class="role-dot"></span>
                        <span>Aura</span>
                    </div>
                    <span class="message-time tabular-nums">${this.formatTimestamp()}</span>
                </div>
                <div class="message-bubble ${isFinal ? '' : 'partial'}"></div>
            `;
            this.chatHistory.appendChild(row);
            this.currentAssistantBubble = row.querySelector(".message-bubble");
            this.currentAssistantTimeEl = row.querySelector(".message-time");
        }

        const targetBubble = this.currentAssistantBubble;
        this.renderRichAssistantContent(targetBubble, text, isFinal);

        if (isFinal) {
            targetBubble.classList.remove("partial");
            if (this.currentAssistantTimeEl) {
                this.currentAssistantTimeEl.textContent = this.formatTimestamp();
            }
            this.currentAssistantBubble = null;
            this.currentAssistantTimeEl = null;
        }
        this.chatHistory.scrollTop = this.chatHistory.scrollHeight;
    }

    escapeHtml(str) {
        return String(str || "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    formatInlineMarkdown(rawText) {
        const escaped = this.escapeHtml(rawText);
        return escaped
            .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
            .replace(/`([^`\n]+)`/g, '<code class="inline-code">$1</code>');
    }

    splitMessageSegments(rawText) {
        const normalized = String(rawText || "").replace(/\r\n/g, "\n");
        const segments = [];
        const fenceRegex = /```([a-zA-Z0-9_-]*)[ \t]*\n?([\s\S]*?)```/g;
        let lastIndex = 0;
        let match;

        while ((match = fenceRegex.exec(normalized)) !== null) {
            const before = normalized.slice(lastIndex, match.index).trim();
            if (before) segments.push({ type: "text", content: before });

            const lang = (match[1] || "").trim().toLowerCase();
            const body = (match[2] || "").trim();
            segments.push({
                type: lang === "mermaid" ? "mermaid" : "code",
                lang,
                content: body,
                complete: true
            });
            lastIndex = fenceRegex.lastIndex;
        }

        const remainder = normalized.slice(lastIndex);
        const openIdx = remainder.indexOf("```");
        if (openIdx !== -1) {
            const before = remainder.slice(0, openIdx).trim();
            if (before) segments.push({ type: "text", content: before });
            const afterOpen = remainder.slice(openIdx + 3);
            const firstNl = afterOpen.indexOf("\n");
            const lang = (firstNl === -1 ? afterOpen : afterOpen.slice(0, firstNl)).trim().toLowerCase();
            const body = (firstNl === -1 ? "" : afterOpen.slice(firstNl + 1)).trim();
            segments.push({
                type: lang === "mermaid" ? "mermaid" : "code",
                lang,
                content: body,
                complete: false
            });
        } else {
            const cleanRem = remainder.trim();
            if (cleanRem) segments.push({ type: "text", content: cleanRem });
        }

        return segments;
    }

    renderRichAssistantContent(bubble, rawText, isFinal) {
        const segments = this.splitMessageSegments(rawText);
        const hasBlocks = segments.some((s) => s.type !== "text");

        if (!hasBlocks) {
            bubble.textContent = rawText;
            return;
        }

        bubble.innerHTML = "";
        for (const seg of segments) {
            if (seg.type === "text") {
                const proseEl = document.createElement("div");
                proseEl.className = "md-prose";
                const paragraphs = seg.content.split(/\n{2,}/);
                for (const para of paragraphs) {
                    const p = document.createElement("p");
                    p.innerHTML = this.formatInlineMarkdown(para).replace(/\n/g, "<br>");
                    proseEl.appendChild(p);
                }
                bubble.appendChild(proseEl);
            } else if (seg.type === "mermaid") {
                if (!isFinal) {
                    const pending = document.createElement("div");
                    pending.className = "diagram-pending";
                    pending.textContent = seg.complete
                        ? "Diagram captured — rendering visual..."
                        : "Building flowchart diagram...";
                    bubble.appendChild(pending);
                } else {
                    const card = this.createMermaidCard(seg.content);
                    bubble.appendChild(card);
                    this.renderMermaidCard(card, seg.content);
                }
            } else {
                const codeCard = this.createCodeCard(seg.lang, seg.content);
                bubble.appendChild(codeCard);
            }
        }
    }

    createCodeCard(lang, code) {
        const card = document.createElement("div");
        card.className = "code-block-card";

        const header = document.createElement("div");
        header.className = "code-block-header";
        const label = document.createElement("span");
        label.className = "code-lang-label";
        label.textContent = lang || "code";

        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "diagram-action-btn";
        copyBtn.textContent = "Copy";
        copyBtn.addEventListener("click", () => {
            if (navigator.clipboard) {
                navigator.clipboard.writeText(code).catch(() => {});
            }
            copyBtn.textContent = "Copied";
            setTimeout(() => { copyBtn.textContent = "Copy"; }, 1200);
        });

        header.appendChild(label);
        header.appendChild(copyBtn);

        const pre = document.createElement("pre");
        pre.className = "code-block-pre scroll-clean";
        const codeEl = document.createElement("code");
        codeEl.textContent = code;
        pre.appendChild(codeEl);

        card.appendChild(header);
        card.appendChild(pre);
        return card;
    }

    createMermaidCard(code) {
        const card = document.createElement("div");
        card.className = "diagram-card";

        const header = document.createElement("div");
        header.className = "diagram-card-header";

        const title = document.createElement("span");
        title.className = "diagram-card-title";
        title.textContent = "Flowchart / Diagram";

        const actions = document.createElement("div");
        actions.className = "diagram-card-actions";

        const codeBtn = document.createElement("button");
        codeBtn.type = "button";
        codeBtn.className = "diagram-action-btn";
        codeBtn.textContent = "Code";

        const expandBtn = document.createElement("button");
        expandBtn.type = "button";
        expandBtn.className = "diagram-action-btn";
        expandBtn.textContent = "Expand";

        actions.appendChild(codeBtn);
        actions.appendChild(expandBtn);
        header.appendChild(title);
        header.appendChild(actions);

        const canvas = document.createElement("div");
        canvas.className = "diagram-canvas scroll-clean";

        const sourcePre = document.createElement("pre");
        sourcePre.className = "diagram-source scroll-clean";
        sourcePre.hidden = true;
        const sourceCode = document.createElement("code");
        sourceCode.textContent = code;
        sourcePre.appendChild(sourceCode);

        codeBtn.addEventListener("click", () => {
            const showingCode = !sourcePre.hidden;
            sourcePre.hidden = showingCode;
            canvas.hidden = !showingCode;
            codeBtn.textContent = showingCode ? "Code" : "Diagram";
        });

        expandBtn.addEventListener("click", () => this.openDiagramModal(canvas));
        canvas.addEventListener("click", () => this.openDiagramModal(canvas));

        card.appendChild(header);
        card.appendChild(canvas);
        card.appendChild(sourcePre);
        card._canvas = canvas;
        card._sourcePre = sourcePre;
        card._codeBtn = codeBtn;
        card._expandBtn = expandBtn;
        return card;
    }

    normalizeMermaidSyntax(rawCode) {
        return String(rawCode || "")
            .replace(/\r\n/g, "\n")
            .split("\n")
            .map((line) => {
                const t = line.trim();
                if (t.startsWith("%%") || t.startsWith("subgraph ") || t.startsWith("classDef ")) {
                    return line;
                }
                // Quote simple unquoted square-bracket labels containing special characters like () or :
                return line.replace(/(\b[A-Za-z0-9_-]+)\[(?!\[|\(|\/|\\|")([^\]\n"]+)\]/g, '$1["$2"]');
            })
            .join("\n")
            .trim();
    }

    async renderMermaidCard(card, rawCode) {
        const canvas = card._canvas;
        this.initMermaid();

        if (!this.mermaidInitialized || typeof window.mermaid === "undefined") {
            canvas.hidden = true;
            card._sourcePre.hidden = false;
            return;
        }

        const attempts = [String(rawCode || "").trim(), this.normalizeMermaidSyntax(rawCode)];
        for (const candidate of attempts) {
            if (!candidate) continue;
            this.diagramSeq += 1;
            const uid = `aura-mermaid-${this.diagramSeq}`;
            try {
                const { svg, bindFunctions } = await window.mermaid.render(uid, candidate);
                canvas.innerHTML = svg;
                if (typeof bindFunctions === "function") {
                    bindFunctions(canvas);
                }
                this.chatHistory.scrollTop = this.chatHistory.scrollHeight;
                return;
            } catch (err) {
                const orphan = document.getElementById(`d${uid}`) || document.getElementById(uid);
                if (orphan) orphan.remove();
            }
        }

        // Graceful fallback if Mermaid could not parse diagram syntax
        const note = document.createElement("div");
        note.className = "diagram-fallback-note";
        note.textContent = "Could not render visual diagram — showing Mermaid source:";
        card.insertBefore(note, card._sourcePre);
        canvas.hidden = true;
        card._sourcePre.hidden = false;
        card._codeBtn.hidden = true;
        if (card._expandBtn) card._expandBtn.hidden = true;
    }

    openDiagramModal(sourceCanvas) {
        if (!this.diagramModal || !this.diagramModalBody || !sourceCanvas) return;
        const svg = sourceCanvas.querySelector("svg");
        if (!svg) return;
        this.diagramModalBody.innerHTML = "";
        const cloned = svg.cloneNode(true);
        cloned.removeAttribute("style");
        this.diagramModalBody.appendChild(cloned);
        this.diagramModal.hidden = false;
    }

    closeDiagramModal() {
        if (!this.diagramModal || !this.diagramModalBody) return;
        this.diagramModal.hidden = true;
        this.diagramModalBody.innerHTML = "";
    }

    sendTextMessage() {
        const text = this.textInput.value.trim();
        if (!text) return;

        this.unlockAudioPlayback();
        this.flushAudioPlayback();
        this.finalizeOpenAssistantBubble();
        this.renderUserMessage(text, true);
        this.setOrbState("thinking", "Thinking...");
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({ type: "text_prompt", text: text }));
        }
        this.textInput.value = "";
    }
}

// Initialize on page load
window.addEventListener("DOMContentLoaded", () => {
    window.auraClient = new AuraVoiceClient();
});
