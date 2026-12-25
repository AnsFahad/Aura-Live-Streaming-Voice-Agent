import pytest
import numpy as np
import os
from app.config import settings
from app.vad.silero import SileroVAD, VoiceActivityDetector
from app.llm.sentence_buffer import SentenceBoundaryBuffer
from app.tts.cartesia_stream import CartesiaStreamingTTS
from app.asr.deepgram_stream import DeepgramStreamingASR
from app.session import SessionContext

def test_silero_vad_initialization():
    assert os.path.exists(settings.VAD_MODEL_PATH), "VAD ONNX model file must exist"
    vad = SileroVAD(settings.VAD_MODEL_PATH, sample_rate=16000)
    
    # Silence frame (zeros)
    silence = np.zeros(512, dtype=np.float32)
    prob_silence = vad.process_frame(silence)
    assert 0.0 <= prob_silence < 0.1, f"Expected near zero probability for silence, got {prob_silence}"

def test_voice_activity_detector_pcm():
    detector = VoiceActivityDetector(
        model_path=settings.VAD_MODEL_PATH,
        threshold=0.5,
        sample_rate=16000,
        frame_size=512
    )
    
    # 512 samples of 16-bit zeros = 1024 bytes
    silence_pcm = bytes(1024)
    prob, turn_completed, should_barge_in = detector.process_pcm_bytes(silence_pcm)
    assert prob is not None
    assert prob < 0.1
    assert not turn_completed
    assert not should_barge_in

def test_sentence_boundary_buffering_primary():
    sbb = SentenceBoundaryBuffer()
    
    tokens = ["Hello ", "there! ", "How ", "can ", "I ", "help ", "you ", "today? ", "I ", "am ", "ready."]
    all_chunks = []
    
    for t in tokens:
        chunks = sbb.process_token(t)
        all_chunks.extend(chunks)
        
    all_chunks.extend(sbb.flush())
    
    assert len(all_chunks) == 3
    assert all_chunks[0] == "Hello there!"
    assert all_chunks[1] == "How can I help you today?"
    assert all_chunks[2] == "I am ready."

def test_sentence_boundary_buffering_clause_threshold():
    sbb = SentenceBoundaryBuffer(min_clause_words=3, max_buffer_words=6)
    
    # Long run without period, but with comma
    tokens = ["This ", "is ", "a ", "long ", "clause, ", "and ", "now ", "it ", "continues."]
    all_chunks = []
    for t in tokens:
        chunks = sbb.process_token(t)
        all_chunks.extend(chunks)
    all_chunks.extend(sbb.flush())

    assert len(all_chunks) >= 2
    assert "This is a long clause," in all_chunks[0]


def test_sentence_boundary_buffering_skips_mermaid_blocks():
    sbb = SentenceBoundaryBuffer()

    stream = [
        "Here is how ",
        "a BST works.\n\n``",
        "`mermaid\nflowchart TD\n",
        "A[\"Root (10)\"] --> B[\"Left (5)\"]\n",
        "B --> C[\"Done.\"]\n``",
        "`\n\nSearch takes logarithmic average time."
    ]
    all_chunks = []
    for t in stream:
        all_chunks.extend(sbb.process_token(t))
    all_chunks.extend(sbb.flush())

    joined = " ".join(all_chunks)
    assert "Here is how a BST works." in joined
    assert "Search takes logarithmic average time." in joined
    assert "flowchart" not in joined
    assert "mermaid" not in joined
    assert "Root (10)" not in joined


def test_cartesia_set_voice_updates_active_voice():
    tts = CartesiaStreamingTTS(context_id="test-session")
    original_voice = tts.voice_id

    assert tts.set_voice("  694f9389-aac1-45b6-b726-9d9369183238  ") is True
    assert tts.voice_id == "694f9389-aac1-45b6-b726-9d9369183238"
    assert tts.set_voice("   ") is False
    assert tts.voice_id == "694f9389-aac1-45b6-b726-9d9369183238"
    assert original_voice != ""
    assert tts._format_voice_param("abc", "2026-08-14") == "abc"
    assert tts._format_voice_param("abc", "2025-04-16") == {"mode": "id", "id": "abc"}


def test_deepgram_receive_handles_list_channel_events():
    import asyncio
    import json

    class FakeDeepgramWS:
        def __init__(self, frames):
            self._frames = list(frames)

        async def recv(self):
            if not self._frames:
                raise asyncio.CancelledError()
            return self._frames.pop(0)

    async def _run():
        asr = DeepgramStreamingASR()
        asr.is_mock = False
        asr._connected = True
        asr.ws = FakeDeepgramWS([
            json.dumps({"type": "SpeechStarted", "channel": [0, 1], "timestamp": 1.2}),
            json.dumps({"type": "Metadata", "request_id": "req-1"}),
            json.dumps({
                "type": "Results",
                "is_final": True,
                "speech_final": True,
                "channel": {"alternatives": [{"transcript": "hello aura"}]}
            }),
        ])

        events = []
        try:
            async for ev in asr.receive_transcripts():
                events.append(ev)
        except asyncio.CancelledError:
            pass
        return events

    events = asyncio.run(_run())
    assert len(events) == 1
    assert events[0]["text"] == "hello aura"
    assert events[0]["is_final"] is True


def test_session_client_playback_barge_in_reset():
    import asyncio
    import json

    class FakeWS:
        def __init__(self):
            self.texts = []

        async def send_text(self, data: str):
            self.texts.append(json.loads(data))

    async def _run():
        ws = FakeWS()
        session = SessionContext("test-barge-in", ws)
        session.set_client_playback(True)
        assert session.client_is_playing is True

        await session._trigger_barge_in()
        assert session.client_is_playing is False
        assert session.barge_in_count == 1
        assert any(msg.get("type") == "interrupt" for msg in ws.texts)

    asyncio.run(_run())
