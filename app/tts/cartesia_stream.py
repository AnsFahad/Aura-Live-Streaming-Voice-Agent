import asyncio
import base64
import json
import logging
import math
import struct
import time
import uuid
from typing import AsyncGenerator, Dict, List, Optional
import httpx
import websockets
from app.config import settings

logger = logging.getLogger("aura.tts")

_CARTESIA_VOICES_CACHE: Dict[str, object] = {
    "api_key": "",
    "expires_at": 0.0,
    "voices": [],
}


async def list_cartesia_voices() -> List[Dict[str, str]]:
    """
    Fetches English voices available for the configured Cartesia API key.
    Caches results briefly in memory and always includes the configured default voice.
    """
    if settings.is_mock_tts:
        return []

    now = time.monotonic()
    if (
        _CARTESIA_VOICES_CACHE.get("api_key") == settings.CARTESIA_API_KEY
        and now < float(_CARTESIA_VOICES_CACHE.get("expires_at", 0.0))
        and _CARTESIA_VOICES_CACHE.get("voices")
    ):
        return list(_CARTESIA_VOICES_CACHE["voices"])  # type: ignore[arg-type]

    voices: List[Dict[str, str]] = []
    seen_ids = set()

    for version in ("2026-08-14", "2025-04-16"):
        headers = {
            "Authorization": f"Bearer {settings.CARTESIA_API_KEY}",
            "X-API-Key": settings.CARTESIA_API_KEY,
            "Cartesia-Version": version,
        }
        try:
            async with httpx.AsyncClient(timeout=6.0) as client:
                resp = await client.get(
                    "https://api.cartesia.ai/voices",
                    params={"limit": 100},
                    headers=headers,
                )
            if resp.status_code != 200:
                logger.warning(f"Cartesia /voices HTTP {resp.status_code} (ver={version}): {resp.text[:200]}")
                continue

            payload = resp.json()
            raw_list = payload.get("data", []) if isinstance(payload, dict) else (payload if isinstance(payload, list) else [])

            english_items = [
                v for v in raw_list
                if isinstance(v, dict) and (v.get("language") or "en").lower().startswith("en")
            ]
            source_items = english_items or [v for v in raw_list if isinstance(v, dict)]

            for item in source_items:
                vid = (item.get("id") or "").strip()
                name = (item.get("name") or "").strip()
                if not vid or not name or vid in seen_ids:
                    continue
                seen_ids.add(vid)
                voices.append({
                    "id": vid,
                    "name": name,
                    "gender": (item.get("gender") or "").strip(),
                    "description": (item.get("description") or "").strip(),
                })
            if voices:
                break
        except Exception as e:
            logger.warning(f"Failed fetching Cartesia voices (ver={version}): {e}")

    default_id = (settings.CARTESIA_VOICE_ID or "").strip()
    if default_id and default_id not in seen_ids:
        voices.insert(0, {
            "id": default_id,
            "name": "Barbershop Man (Default)",
            "gender": "masculine",
            "description": "Default configured Cartesia voice",
        })
    elif default_id:
        voices.sort(key=lambda v: (0 if v["id"] == default_id else 1, v["name"].lower()))

    if voices:
        _CARTESIA_VOICES_CACHE["api_key"] = settings.CARTESIA_API_KEY
        _CARTESIA_VOICES_CACHE["expires_at"] = now + 300.0
        _CARTESIA_VOICES_CACHE["voices"] = list(voices)

    return voices

class CartesiaStreamingTTS:
    """
    Streaming Text-to-Speech client for Cartesia AI Sonic API (WebSocket + HTTP /tts/bytes fallback).
    Accepts text clauses/sentences and yields raw 16kHz 16-bit PCM audio chunks.
    """
    _shared_http_client: Optional[httpx.AsyncClient] = None

    def __init__(self, context_id: str):
        self.context_id = context_id
        self._active_context_id: Optional[str] = None
        self.api_key = settings.CARTESIA_API_KEY
        self.voice_id = settings.CARTESIA_VOICE_ID
        self.model_id = settings.CARTESIA_MODEL
        self.is_mock = settings.is_mock_tts
        self.ws: Optional[websockets.WebSocketClientProtocol] = None
        self.ws_version: str = "2026-08-14"
        self.use_http_fallback: bool = False
        self.connect_error: Optional[str] = None
        self._connected = False

    @classmethod
    def _get_http_client(cls) -> httpx.AsyncClient:
        if cls._shared_http_client is None or cls._shared_http_client.is_closed:
            cls._shared_http_client = httpx.AsyncClient(
                timeout=httpx.Timeout(12.0, connect=6.0),
                limits=httpx.Limits(max_keepalive_connections=20, max_connections=50),
            )
        return cls._shared_http_client

    @staticmethod
    def _format_voice_param(voice_id: str, api_version: str):
        """Cartesia >= 2026-08-14 expects voice ID string directly; older versions expect {mode, id}."""
        if api_version >= "2026-06-01":
            return voice_id
        return {"mode": "id", "id": voice_id}

    def set_voice(self, voice_id: str) -> bool:
        """Updates active Cartesia voice ID for subsequent synthesis chunks."""
        clean_id = (voice_id or "").strip()
        if not clean_id:
            return False
        self.voice_id = clean_id
        logger.info(f"Session {self.context_id} Cartesia voice updated to {clean_id}")
        return True

    async def connect(self):
        """Connects to Cartesia TTS WebSocket, falling back to Cartesia HTTP /tts/bytes if WS fails."""
        if self.is_mock:
            self._connected = True
            logger.info("CartesiaStreamingTTS connected in MOCK / OFFLINE mode.")
            return

        last_err = None
        for version in ("2026-08-14", "2025-04-16"):
            url = f"{settings.CARTESIA_WS_URL}?api_key={self.api_key}&cartesia_version={version}"
            headers = {
                "Authorization": f"Bearer {self.api_key}",
                "X-API-Key": self.api_key,
                "Cartesia-Version": version,
            }
            try:
                self.ws = await websockets.connect(url, additional_headers=headers, open_timeout=8)
                self.ws_version = version
                self.use_http_fallback = False
                self.connect_error = None
                self._connected = True
                logger.info(f"Connected to Cartesia AI Sonic WebSocket (version={version}).")
                return
            except Exception as e:
                last_err = str(e)
                logger.warning(f"Cartesia WebSocket connect failed (version={version}): {e}")
                self.ws = None
                if any(code in last_err for code in ("401", "402", "403")):
                    # Auth/billing rejection cannot be fixed by /tts/bytes; switch immediately to browser TTS
                    self.connect_error = last_err
                    self.is_mock = True
                    self.use_http_fallback = False
                    self._connected = True
                    logger.warning(f"Cartesia rejected connection ({last_err}); falling back to browser TTS.")
                    return

        # Keep Cartesia active via REST HTTP streaming (/tts/bytes) only for WS-specific failures
        self.connect_error = last_err
        self.use_http_fallback = True
        self._connected = True
        logger.warning(f"Cartesia WebSocket unavailable ({last_err}); using Cartesia HTTP /tts/bytes.")

    async def _stream_speech_http(self, text_chunk: str) -> AsyncGenerator[bytes, None]:
        """Streams raw 16kHz PCM chunks from Cartesia REST POST /tts/bytes."""
        client = self._get_http_client()
        candidate_models = list(dict.fromkeys([self.model_id, "sonic-3.6", "sonic-3", "sonic-2"]))
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "X-API-Key": self.api_key,
            "Cartesia-Version": "2026-08-14",
            "Content-Type": "application/json",
        }

        for model_candidate in candidate_models:
            payload = {
                "model_id": model_candidate,
                "transcript": text_chunk,
                "voice": self.voice_id,
                "output_format": {
                    "container": "raw",
                    "encoding": "pcm_s16le",
                    "sample_rate": settings.SAMPLE_RATE,
                },
                "language": "en",
            }
            try:
                async with client.stream("POST", "https://api.cartesia.ai/tts/bytes", headers=headers, json=payload) as resp:
                    if resp.status_code in (401, 402, 403):
                        err_body = (await resp.aread()).decode("utf-8", errors="ignore")
                        self.connect_error = f"HTTP {resp.status_code}: {err_body[:160]}"
                        logger.error(f"Cartesia auth/billing error on /tts/bytes ({resp.status_code}): {err_body[:200]}")
                        self.is_mock = True
                        return
                    if resp.status_code != 200:
                        err_body = (await resp.aread()).decode("utf-8", errors="ignore")
                        logger.warning(f"Cartesia /tts/bytes {model_candidate} returned HTTP {resp.status_code}: {err_body[:200]}")
                        continue

                    buffer = bytearray()
                    yielded_any = False
                    async for chunk in resp.aiter_bytes():
                        if not chunk:
                            continue
                        buffer.extend(chunk)
                        # Align PCM chunks to even 2-byte sample boundaries
                        even_len = len(buffer) - (len(buffer) % 2)
                        if even_len >= 2048:
                            yield bytes(buffer[:even_len])
                            del buffer[:even_len]
                            yielded_any = True
                    even_len = len(buffer) - (len(buffer) % 2)
                    if even_len > 0:
                        yield bytes(buffer[:even_len])
                        yielded_any = True
                    if yielded_any:
                        self.model_id = model_candidate
                        self.connect_error = None
                        return
            except asyncio.CancelledError:
                raise
            except Exception as e:
                logger.warning(f"Cartesia HTTP /tts/bytes exception ({model_candidate}): {e}")

    async def stream_speech(self, text_chunk: str, is_last_chunk: bool = False) -> AsyncGenerator[bytes, None]:
        """
        Sends a sentence/clause to Cartesia and streams back raw audio PCM chunks.
        Uses Cartesia WebSocket (or HTTP /tts/bytes fallback) with current self.voice_id.
        Handles barge-in cancellation via asyncio.CancelledError.
        """
        if not text_chunk.strip():
            return

        if self.is_mock:
            async for audio_chunk in self._mock_stream_speech(text_chunk):
                yield audio_chunk
            return

        if self.use_http_fallback:
            async for audio_chunk in self._stream_speech_http(text_chunk):
                yield audio_chunk
            return

        candidate_models = list(dict.fromkeys([self.model_id, "sonic-3.6", "sonic-3", "sonic-2"]))
        voice_payload = self._format_voice_param(self.voice_id, self.ws_version)

        for model_candidate in candidate_models:
            req_context_id = f"{self.context_id}-{uuid.uuid4().hex[:8]}"
            self._active_context_id = req_context_id

            payload = {
                "context_id": req_context_id,
                "model_id": model_candidate,
                "transcript": text_chunk,
                "language": "en",
                "voice": voice_payload,
                "output_format": {
                    "container": "raw",
                    "encoding": "pcm_s16le",
                    "sample_rate": settings.SAMPLE_RATE
                },
                "continue": False
            }

            try:
                if not self.ws:
                    await self.connect()
                    if self.is_mock:
                        return
                    if self.use_http_fallback or not self.ws:
                        async for audio_chunk in self._stream_speech_http(text_chunk):
                            yield audio_chunk
                        return
                    voice_payload = self._format_voice_param(self.voice_id, self.ws_version)
                    payload["voice"] = voice_payload

                try:
                    await self.ws.send(json.dumps(payload))
                except websockets.exceptions.ConnectionClosed:
                    logger.info("Cartesia WebSocket closed between turns; reconnecting...")
                    self.ws = None
                    await self.connect()
                    if self.is_mock:
                        return
                    if self.use_http_fallback or not self.ws:
                        async for audio_chunk in self._stream_speech_http(text_chunk):
                            yield audio_chunk
                        return
                    voice_payload = self._format_voice_param(self.voice_id, self.ws_version)
                    payload["voice"] = voice_payload
                    await self.ws.send(json.dumps(payload))

                yielded_audio = False
                retry_next_model = False

                while True:
                    msg = await asyncio.wait_for(self.ws.recv(), timeout=5.0)
                    if isinstance(msg, bytes):
                        yielded_audio = True
                        yield msg
                    elif isinstance(msg, str):
                        data = json.loads(msg)
                        msg_ctx = data.get("context_id")
                        if msg_ctx and msg_ctx != req_context_id:
                            # Discard stale frames belonging to an earlier interrupted chunk
                            continue

                        if data.get("type") == "chunk":
                            b64_audio = data.get("data", "")
                            if b64_audio:
                                yielded_audio = True
                                yield base64.b64decode(b64_audio)
                        elif data.get("type") == "error" or data.get("error"):
                            err_text = str(data).lower()
                            logger.error(f"Cartesia TTS API error ({model_candidate}, version={self.ws_version}): {data}")
                            if "voice" in err_text and isinstance(voice_payload, dict):
                                voice_payload = self.voice_id
                                retry_next_model = True
                            elif "voice" in err_text and isinstance(voice_payload, str):
                                voice_payload = {"mode": "id", "id": self.voice_id}
                                retry_next_model = True
                            elif "model" in err_text or "sunset" in err_text or "not_found" in err_text:
                                retry_next_model = True
                            elif any(k in err_text for k in ("unauthorized", "invalid api", "credit", "quota", "payment")):
                                self.connect_error = str(data.get("error") or data)[:160]
                                self.is_mock = True
                            break
                        elif data.get("done", False) or data.get("type") in ("done", "flush_done"):
                            break

                if retry_next_model and not yielded_audio:
                    continue
                if yielded_audio:
                    self.model_id = model_candidate
                    self.connect_error = None
                    return
                if not self.is_mock:
                    # Fall back to Cartesia HTTP /tts/bytes before falling back to browser TTS
                    async for audio_chunk in self._stream_speech_http(text_chunk):
                        yielded_audio = True
                        yield audio_chunk
                return

            except asyncio.CancelledError:
                logger.info("Cartesia TTS synthesis cancelled due to barge-in.")
                if self.ws and not self.is_mock and self._active_context_id:
                    try:
                        await self.ws.send(json.dumps({"context_id": self._active_context_id, "cancel": True}))
                    except Exception:
                        pass
                raise
            except websockets.exceptions.ConnectionClosed as e:
                logger.warning(f"Cartesia WS closed mid-stream ({model_candidate}): {e}; resetting socket.")
                self.ws = None
                if not yielded_audio:
                    continue
                return
            except Exception as e:
                logger.error(f"Error in Cartesia TTS WS stream ({model_candidate}): {e}; trying HTTP /tts/bytes.")
                self.ws = None
                async for audio_chunk in self._stream_speech_http(text_chunk):
                    yield audio_chunk
                return

    async def _mock_stream_speech(self, text: str) -> AsyncGenerator[bytes, None]:
        """
        Synthesizes smooth, natural-sounding audio frames (formant modulated waveform)
        for offline testing. Paced at actual audio playback rate.
        """
        words = text.split()
        sample_rate = settings.SAMPLE_RATE
        chunk_duration_s = 0.05  # 50ms audio chunk
        samples_per_chunk = int(sample_rate * chunk_duration_s)

        # Base pitch and harmonics for pleasant vocal simulation
        base_freq = 220.0  # A3 pitch
        time_counter = 0.0

        for word_idx, word in enumerate(words):
            word_duration = max(0.18, len(word) * 0.04)  # ~180-350ms per word
            chunks_for_word = int(word_duration / chunk_duration_s)
            
            # Subtle pitch inflection based on punctuation
            inflection = 1.15 if word.endswith("?") else (0.9 if word.endswith(".") else 1.0)
            current_pitch = base_freq * (1.0 + (word_idx % 4) * 0.05) * inflection

            for c in range(chunks_for_word):
                samples = []
                for s in range(samples_per_chunk):
                    t = time_counter + (s / sample_rate)
                    # Envelope modulation to avoid clicks
                    envelope = min(1.0, 4.0 * (s / samples_per_chunk)) * min(1.0, 4.0 * ((samples_per_chunk - s) / samples_per_chunk))
                    # Fundamental + 2nd harmonic (warm human vocal formant approximation)
                    v = 0.4 * math.sin(2 * math.pi * current_pitch * t) + \
                        0.2 * math.sin(2 * math.pi * (current_pitch * 2) * t) + \
                        0.1 * math.sin(2 * math.pi * (current_pitch * 3) * t)
                    v = max(-1.0, min(1.0, v * envelope))
                    samples.append(int(v * 28000))

                time_counter += chunk_duration_s
                pcm_data = struct.pack(f"<{len(samples)}h", *samples)
                yield pcm_data
                # Deliver at true real-time audio playback rate
                await asyncio.sleep(chunk_duration_s * 0.95)

    async def close(self):
        """Closes TTS connection."""
        self._connected = False
        if self.ws:
            try:
                await self.ws.close()
            except Exception:
                pass
            self.ws = None
