// Aura Voice Agent Web Client
class AuraVoiceClient {
    constructor() {
        this.ws = null;
        this.audioContext = null;
        this.micStream = null;
        this.workletNode = null;
        this.scriptProcessor = null;
        this.zeroGain = null;
        this.recognition = null;
        this.recognitionRunning = false;
        this.recognitionStartedAt = 0;
        this.isRecording = false;
        this.pendingInterimText = "";
        this.interimCommitTimer = null;
        this.lastSubmittedText = "";
        this.lastSubmittedAt = 0;
        this.lastPongAt = Date.now();

        // Audio playback & speech queue state
        this.activeSourceNodes = [];
        this.isPlayingAudio = false;
        this.nextPlaybackTime = 0;
        this.isMockMode = true;
        this.speechQueue = [];
        this.isSpeakingQueueActive = false;
        this.selectedVoice = null;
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
        this.interruptedStateTimer = null;

        this.initEventListeners();
        this.initVoiceSelector();
        this.initSpeechRecognition();
        this.connectWebSocket();
        this.startKeepAliveWatchdog();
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
        if (!("speechSynthesis" in window)) return;

        const populateVoices = () => {
            const voices = window.speechSynthesis.getVoices();
            if (!this.voiceSelect) return;

            this.voiceSelect.innerHTML = "";
            const defaultOpt = document.createElement("option");
            defaultOpt.value = "";
            defaultOpt.textContent = "System Default Voice (Auto)";
            this.voiceSelect.appendChild(defaultOpt);

            let bestLocalVoice = null;
            let firstLocalEnglish = null;

            voices.forEach((v) => {
                if (v.lang.startsWith("en")) {
                    const opt = document.createElement("option");
                    opt.value = v.name;
                    opt.textContent = `${v.name} (${v.lang})`;
                    this.voiceSelect.appendChild(opt);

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
                }
            });

            // Never auto-select remote Google voices (they frequently mute/hang in Chrome);
            // use local OS voice or System Default ("") cleanly.
            const chosen = bestLocalVoice || firstLocalEnglish || null;
            if (chosen) {
                this.voiceSelect.value = chosen.name;
                this.selectedVoice = chosen;
            } else {
                this.voiceSelect.value = "";
                this.selectedVoice = null;
            }
        };

        populateVoices();
        if (speechSynthesis.onvoiceschanged !== undefined) {
            speechSynthesis.onvoiceschanged = populateVoices;
        }

        if (this.voiceSelect) {
            this.voiceSelect.addEventListener("change", () => {
                const voices = window.speechSynthesis.getVoices();
                this.selectedVoice = voices.find(v => v.name === this.voiceSelect.value) || null;
            });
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
            // Do not fight echo-gating while Aura is speaking on laptop speakers
            if (this.isRecording && !(this.audioMode === "speakers" && this.isPlayingAudio)) {
                setTimeout(() => {
                    this.safeStartRecognition();
                }, 150);
            }
        };
    }

    safeStartRecognition() {
        if (!this.isRecording || !this.recognition || this.recognitionRunning) return;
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
                    this.isPlayingAudio = false;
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
                if (this.valMode) {
                    const modes = msg.modes || {};
                    this.isMockMode = (modes.tts_mode === "mock");
                    this.valMode.textContent = this.isMockMode ? "Simulation" : "Production";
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
                this.renderAssistantMessage(msg.text, msg.is_final);
                break;

            case "speak_sentence":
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

    speakNaturalVoice(text) {
        if (!("speechSynthesis" in window)) return;

        const clean = text.replace(/[*#_`~>\[\]]/g, "").replace(/\n+/g, " ").trim();
        if (!clean) return;

        this.speechQueue.push(clean);
        this.processSpeechQueue();
    }

    processSpeechQueue() {
        if (this.isSpeakingQueueActive || this.speechQueue.length === 0) return;

        const text = this.speechQueue.shift();
        this.isSpeakingQueueActive = true;
        this.isPlayingAudio = true;
        this.setOrbState(
            "speaking",
            this.audioMode === "speakers" ? "Aura speaking..." : "Aura speaking... (Speak to interrupt)"
        );

        if (this.audioMode === "speakers" && this.recognition && this.recognitionRunning) {
            try { this.recognition.stop(); } catch (e) {}
        }

        const speakAttempt = (useDefaultVoice) => {
            if ("speechSynthesis" in window) {
                window.speechSynthesis.resume();
            }

            const utterance = new SpeechSynthesisUtterance(text);
            utterance.rate = 1.1;
            utterance.pitch = 1.0;
            utterance.volume = 1.0;

            // Store strong root reference to prevent Chromium Bug #679437 garbage-collection freeze!
            this.currentUtterance = utterance;
            this.utteranceStartedAt = Date.now();
            window._activeUtterance = utterance;

            if (!useDefaultVoice && this.selectedVoice) {
                utterance.voice = this.selectedVoice;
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
                this.isSpeakingQueueActive = false;
                this.currentUtterance = null;
                this.utteranceStartedAt = 0;
                window._activeUtterance = null;

                if (this.speechQueue.length > 0) {
                    this.processSpeechQueue();
                } else {
                    this.isPlayingAudio = false;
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
                if (completed) return;
                console.warn("SpeechSynthesis error:", err && err.error ? err.error : err);
                // If custom/remote voice failed, retry once with OS default voice
                if (!useDefaultVoice && utterance.voice) {
                    completed = true;
                    clearTimeout(failsafeTimer);
                    this.selectedVoice = null;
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
        this.setOrbState("interrupted", "Interrupted! Listening to your voice...");

        if (this.valBargeIn && msg.barge_in_count) {
            this.valBargeIn.textContent = msg.barge_in_count;
        }

        if (this.isRecording) {
            this.safeStartRecognition();
        }
    }

    unlockAudioPlayback() {
        try {
            if (!this.audioContext) {
                this.audioContext = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
            }
            if (this.audioContext.state === "suspended") {
                this.audioContext.resume();
            }
        } catch (e) {}

        if ("speechSynthesis" in window) {
            try {
                window.speechSynthesis.resume();
                // Prime speechSynthesis once synchronously inside a user gesture for Safari/mobile Chrome
                if (!this.audioUnlocked && !this.isPlayingAudio) {
                    const primer = new SpeechSynthesisUtterance("");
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
            // Unlock audio synchronously inside click gesture before awaiting mic permissions
            this.unlockAudioPlayback();

            this.micStream = await navigator.mediaDevices.getUserMedia({
                audio: {
                    channelCount: 1,
                    sampleRate: 16000,
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true
                }
            });

            const source = this.audioContext.createMediaStreamSource(this.micStream);

            this.zeroGain = this.audioContext.createGain();
            this.zeroGain.gain.value = 0.0;

            try {
                await this.audioContext.audioWorklet.addModule("/static/pcm-processor.js");
                this.workletNode = new AudioWorkletNode(this.audioContext, "pcm-processor");
                this.workletNode.port.onmessage = (e) => {
                    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                        this.ws.send(e.data);
                    }
                };
                source.connect(this.workletNode);
            } catch (workletErr) {
                this.scriptProcessor = this.audioContext.createScriptProcessor(512, 1, 1);
                this.scriptProcessor.onaudioprocess = (e) => {
                    const inputData = e.inputBuffer.getChannelData(0);
                    const pcmData = new Int16Array(inputData.length);
                    for (let i = 0; i < inputData.length; i++) {
                        const s = Math.max(-1, Math.min(1, inputData[i]));
                        pcmData[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
                    }
                    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                        this.ws.send(pcmData.buffer);
                    }
                };
                source.connect(this.scriptProcessor);
                this.scriptProcessor.connect(this.zeroGain);
                this.zeroGain.connect(this.audioContext.destination);
            }

            this.isRecording = true;
            this.safeStartRecognition();

            this.setToggleButtonRecording(true);
            this.setOrbState("listening", "Listening... Speak naturally");
        } catch (err) {
            console.error("Microphone access error:", err);
            alert("Microphone permission denied or device not found: " + err.message);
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
        if (!this.audioContext) {
            this.audioContext = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
        }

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
        this.isPlayingAudio = true;
        this.setOrbState("speaking", "Aura speaking...");

        if (this.audioMode === "speakers" && this.recognition && this.recognitionRunning) {
            try { this.recognition.stop(); } catch (e) {}
        }

        source.onended = () => {
            const idx = this.activeSourceNodes.indexOf(source);
            if (idx > -1) this.activeSourceNodes.splice(idx, 1);
            if (this.activeSourceNodes.length === 0) {
                this.isPlayingAudio = false;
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
        this.speechQueue = [];
        this.isSpeakingQueueActive = false;
        this.currentUtterance = null;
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
        this.isPlayingAudio = false;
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

        this.currentAssistantBubble.textContent = text;
        if (isFinal) {
            this.currentAssistantBubble.classList.remove("partial");
            if (this.currentAssistantTimeEl) {
                this.currentAssistantTimeEl.textContent = this.formatTimestamp();
            }
            this.currentAssistantBubble = null;
            this.currentAssistantTimeEl = null;
        }
        this.chatHistory.scrollTop = this.chatHistory.scrollHeight;
    }

    sendTextMessage() {
        const text = this.textInput.value.trim();
        if (!text) return;

        this.unlockAudioPlayback();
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
