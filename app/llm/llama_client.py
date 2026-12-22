import asyncio
import json
import logging
import re
from typing import AsyncGenerator, List, Dict, Optional
import httpx
from app.config import settings

logger = logging.getLogger("aura.llm")

from datetime import datetime

def get_dynamic_system_prompt() -> str:
    now = datetime.now()
    date_str = now.strftime("%A, %B %d, %Y")
    time_str = now.strftime("%I:%M %p")
    return f"""You are Aura, an ultra-fast, highly intelligent, and natural conversational voice AI with vast knowledge across software engineering, DSA, system architecture, science, cinema, music, history, and current affairs.
Real-Time Context:
- Today's Date: {date_str}
- Current Time: {time_str}

Response Length Discipline:
- Give concise, MEDIUM-length answers by default (roughly 3 to 5 clear spoken sentences, ~45 to 90 words). Cover the core idea cleanly without rambling or over-explaining every edge detail.
- For quick factual lookups (dates, capitals, yes/no), reply in 1 to 2 direct sentences.
- ONLY give long, exhaustive, step-by-step detailed answers when the user explicitly requests depth (e.g., "in detail", "detailed answer", "deep dive", "step by step", "full breakdown").

Voice & Diagram Formatting Rules:
- Write your prose in natural, flowing spoken sentences without noisy markdown headers (#) or asterisk bullet lists, since your prose is synthesized into speech.
- When explaining a system architecture, project pipeline, workflow, algorithm, or Data Structures & Algorithms (trees, graphs, recursion, DP, state machines) — or whenever the user asks for a diagram or flowchart — include ONE clean visual diagram using a fenced ```mermaid code block alongside your brief spoken summary.
- Mermaid diagram rules (to guarantee valid rendering):
  - Prefer `flowchart TD` or `flowchart LR` (or `sequenceDiagram` for request lifecycles), keeping diagrams compact (5 to 10 nodes).
  - ALWAYS wrap node labels that contain spaces, parentheses, colons, math, or punctuation in double quotes, e.g. `A["User Mic (16kHz)"] --> B["Silero VAD v5"]`.
  - Never put HTML tags like `<br>` inside labels, and never narrate Mermaid syntax in your spoken prose.
- Never refuse safe questions; share accurate, engaging knowledge directly.
"""

AURA_SYSTEM_PROMPT = get_dynamic_system_prompt()

class LlamaClient:
    """
    Streaming LLM Client (Groq / OpenAI-compatible SSE endpoints + offline simulation).
    Uses a shared httpx.AsyncClient connection pool to eliminate per-turn TLS latency
    and falls back across models on 404/429/5xx errors so long sessions never stall.
    """
    _shared_http_client: Optional[httpx.AsyncClient] = None

    def __init__(self):
        self.api_key = settings.GROQ_API_KEY
        self.api_base = settings.LLM_API_BASE
        self.model = settings.LLM_MODEL
        self.is_mock = settings.is_mock_llm

        if self.is_mock:
            logger.info("LlamaClient initialized in MOCK / OFFLINE simulation mode.")
        else:
            logger.info(f"LlamaClient initialized using model {self.model} via {self.api_base}")

    @classmethod
    def _get_http_client(cls) -> httpx.AsyncClient:
        if cls._shared_http_client is None or cls._shared_http_client.is_closed:
            cls._shared_http_client = httpx.AsyncClient(
                timeout=httpx.Timeout(20.0, connect=8.0),
                limits=httpx.Limits(max_keepalive_connections=20, max_connections=50)
            )
        return cls._shared_http_client

    async def stream_chat(
        self,
        messages: List[Dict[str, str]],
        temperature: float = 0.6,
        max_tokens: int = 800
    ) -> AsyncGenerator[str, None]:
        """
        Streams token chunks from LLM asynchronously.
        Handles asyncio.CancelledError cleanly on barge-in.
        """
        if self.is_mock:
            async for token in self._mock_stream_chat(messages):
                yield token
            return

        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json"
        }

        payload_messages = [{"role": "system", "content": get_dynamic_system_prompt()}]
        for m in messages:
            if m.get("role") != "system" and (m.get("content") or "").strip():
                payload_messages.append({"role": m["role"], "content": m["content"]})

        candidate_models = [
            "qwen/qwen3.8-27b",
            self.model,
            "llama-3.3-70b-versatile",
            "llama-3.1-8b-instant",
            "openai/gpt-oss-120b",
            "openai/gpt-oss-20b"
        ]
        # Deduplicate while preserving order
        candidate_models = list(dict.fromkeys(candidate_models))

        client = self._get_http_client()
        last_error_msg = None

        for candidate in candidate_models:
            payload = {
                "model": candidate,
                "messages": payload_messages,
                "stream": True,
                "temperature": temperature,
                "max_tokens": max_tokens
            }

            try:
                async with client.stream("POST", f"{self.api_base}/chat/completions", headers=headers, json=payload) as response:
                    if response.status_code == 404:
                        logger.warning(f"Model {candidate} returned 404 on Groq, trying fallback...")
                        continue
                    elif response.status_code in (429, 500, 502, 503, 504):
                        error_body = await response.aread()
                        last_error_msg = f"HTTP {response.status_code}: {error_body.decode('utf-8', errors='ignore')}"
                        logger.warning(f"Model {candidate} rate-limited/unavailable ({response.status_code}), trying fallback...")
                        continue
                    elif response.status_code != 200:
                        error_body = await response.aread()
                        logger.error(f"LLM API Error {response.status_code}: {error_body.decode('utf-8', errors='ignore')}")
                        yield "I had a momentary glitch connecting to my speech brain. Could you repeat that?"
                        return

                    yielded_any = False
                    checked_think = False
                    in_think_block = False
                    lead_buffer = ""

                    async for line in response.aiter_lines():
                        if not line:
                            continue
                        if line.startswith("data: "):
                            data_str = line[6:].strip()
                            if data_str == "[DONE]":
                                break
                            try:
                                chunk = json.loads(data_str)
                                delta = chunk.get("choices", [{}])[0].get("delta", {})
                                content = delta.get("content", "")
                                if not content:
                                    continue

                                if not checked_think:
                                    lead_buffer += content
                                    stripped = lead_buffer.lstrip()
                                    if len(stripped) < 7 and "<think>".startswith(stripped):
                                        continue
                                    checked_think = True
                                    if stripped.startswith("<think>"):
                                        in_think_block = True
                                        end_idx = stripped.find("</think>")
                                        if end_idx != -1:
                                            in_think_block = False
                                            remainder = stripped[end_idx + len("</think>"):].lstrip()
                                            if remainder:
                                                yielded_any = True
                                                yield remainder
                                        continue
                                    else:
                                        yielded_any = True
                                        yield lead_buffer
                                        lead_buffer = ""
                                        continue

                                if in_think_block:
                                    lead_buffer += content
                                    end_idx = lead_buffer.find("</think>")
                                    if end_idx != -1:
                                        in_think_block = False
                                        remainder = lead_buffer[end_idx + len("</think>"):].lstrip()
                                        lead_buffer = ""
                                        if remainder:
                                            yielded_any = True
                                            yield remainder
                                    continue

                                yielded_any = True
                                yield content
                            except json.JSONDecodeError:
                                continue

                    if not checked_think and lead_buffer.strip() and not lead_buffer.lstrip().startswith("<think>"):
                        yielded_any = True
                        yield lead_buffer

                    if yielded_any:
                        return
                    logger.warning(f"Model {candidate} returned empty stream, trying next fallback...")
                    continue

            except asyncio.CancelledError:
                logger.info("LLM stream cancelled due to barge-in.")
                raise
            except Exception as e:
                last_error_msg = str(e)
                logger.error(f"Exception streaming from {candidate}: {e}")
                continue

        logger.error(f"All candidate LLM models failed. Last error: {last_error_msg}")
        yield "I hit a temporary connection slowdown with my language model. Please ask me again."

    async def _mock_stream_chat(self, messages: List[Dict[str, str]]) -> AsyncGenerator[str, None]:
        """
        High-fidelity conversational simulation engine.
        Answers questions about the resume project, models, science, tech, general knowledge,
        and everyday dialogue naturally.
        """
        last_user_msg = "hello"
        for m in reversed(messages):
            if m.get("role") == "user":
                last_user_msg = m.get("content", "").lower().strip()
                break

        # 1. Models & Tech Stack
        if any(w in last_user_msg for w in ["what lm", "what llm", "which model", "what model", "which lm", "what ai", "llama"]):
            response_text = "I am powered by Meta's Llama 3 model, specifically Llama 3.1 8B, optimized for low-latency streaming inference."
        elif any(w in last_user_msg for w in ["cartesia", "voice", "tts", "sonic"]):
            response_text = "Cartesia AI Sonic provides ultra-low latency streaming voice synthesis, outputting speech chunks in under 150 milliseconds."
        elif any(w in last_user_msg for w in ["deepgram", "asr", "transcription", "speech to text", "stt"]):
            response_text = "Deepgram provides real-time streaming speech recognition via WebSocket, delivering word-level partial transcripts as you speak."
        elif any(w in last_user_msg for w in ["silero", "vad", "voice activity"]):
            response_text = "Silero VAD v5 runs locally via ONNX on 32-millisecond audio frames to detect speech onsets and power 95% accurate barge-in."

        # 2. Architecture & Visual Diagram Demos
        elif any(w in last_user_msg for w in ["architecture", "pipeline", "how does it work", "how do you work", "system design", "diagram", "flowchart"]):
            if any(w in last_user_msg for w in ["bst", "binary search tree", "tree", "dfs", "bfs", "dsa", "sort", "graph", "linked list", "stack", "queue"]):
                response_text = (
                    "Here is how Binary Search Tree lookup and insertion work. "
                    "At each node, you compare the target value against the current node key to branch left or right, achieving logarithmic average time.\n\n"
                    "```mermaid\n"
                    "flowchart TD\n"
                    "    Root[\"Compare key with node\"] -->|\"key == node\"| Found[\"Return node (Found)\"]\n"
                    "    Root -->|\"key < node\"| Left[\"Recurse left subtree\"]\n"
                    "    Root -->|\"key > node\"| Right[\"Recurse right subtree\"]\n"
                    "    Left -->|\"null child\"| InsertL[\"Insert as left child\"]\n"
                    "    Right -->|\"null child\"| InsertR[\"Insert as right child\"]\n"
                    "```"
                )
            else:
                response_text = (
                    "Aura runs a streaming full-duplex voice pipeline over asyncio WebSockets. "
                    "Audio moves from your browser mic through Silero VAD into Deepgram ASR, streams through Llama 3 with sentence boundary buffering, and plays back via Cartesia Sonic.\n\n"
                    "```mermaid\n"
                    "flowchart LR\n"
                    "    Mic[\"Browser Mic (16kHz PCM)\"] --> VAD[\"Silero VAD v5\"]\n"
                    "    VAD --> ASR[\"Deepgram Live ASR\"]\n"
                    "    ASR --> LLM[\"Llama 3 Stream\"]\n"
                    "    LLM --> SBB[\"Sentence Buffer\"]\n"
                    "    SBB --> TTS[\"Cartesia Sonic TTS\"]\n"
                    "    VAD -.->|\"Barge-in\"| TTS\n"
                    "```"
                )
        elif any(w in last_user_msg for w in ["latency", "speed", "fast", "500ms", "time to first audio", "ttfa"]):
            response_text = "I achieve sub-500 millisecond response times by using sentence boundary buffering. The first clause is sent to voice synthesis before the full completion finishes generating."
        elif any(w in last_user_msg for w in ["barge in", "interrupt", "interruption"]):
            response_text = "Silero VAD monitors incoming audio frames in real time. If you speak while I am talking, generation tasks cancel immediately and client playback is flushed without needing to press any button."
        elif any(w in last_user_msg for w in ["concurrency", "concurrent", "100 sessions", "scale"]):
            response_text = "I handle 100 concurrent sessions using Python asyncio coroutines and WebSocket managers, keeping memory footprint around 10 megabytes per active session."

        # 3. Date, Time & Social Media
        elif any(w in last_user_msg for w in ["today's date", "date today", "what is the date", "what day is", "what's the date"]):
            now = datetime.now()
            response_text = f"Today is {now.strftime('%A, %B %d, %Y')}."
        elif any(w in last_user_msg for w in ["what time is it", "current time", "what's the time"]):
            now = datetime.now()
            response_text = f"The current time is {now.strftime('%I:%M %p')}."
        elif any(w in last_user_msg for w in ["instagram", "trending on instagram", "trending today", "trend"]):
            response_text = "On Instagram right now, viral short-form Reels with trending audio clips and storytelling photo carousels are generating the highest engagement."

        # 4. Simple Math & Facts
        elif any(w in last_user_msg for w in ["plus", "minus", "times", "divided by", "math", "+", "-", "*", "/"]):
            # Simple arithmetic evaluator
            try:
                clean_expr = re.sub(r'[^0-9+\-*/.]', '', last_user_msg)
                if clean_expr:
                    ans = eval(clean_expr)
                    response_text = f"The answer is {ans}."
                else:
                    response_text = "I can do math! What numbers would you like me to calculate?"
            except Exception:
                response_text = "I can calculate that for you. Could you rephrase the numbers clearly?"
        elif any(w in last_user_msg for w in ["capital of france", "capital of india", "capital of usa", "capital"]):
            if "france" in last_user_msg: response_text = "The capital of France is Paris."
            elif "india" in last_user_msg: response_text = "The capital of India is New Delhi."
            elif "usa" in last_user_msg or "united states" in last_user_msg: response_text = "The capital of the United States is Washington, D.C."
            else: response_text = "Which country or state's capital are you curious about?"
        elif any(w in last_user_msg for w in ["speed of light"]):
            response_text = "The speed of light in a vacuum is approximately 299,792 kilometers per second, or about 186,000 miles per second."
        elif any(w in last_user_msg for w in ["python", "programming", "code", "coding"]):
            response_text = "Python is a powerful, expressive language ideal for real-time async pipelines, machine learning, and low-latency audio processing."
        elif any(w in last_user_msg for w in ["what is ai", "artificial intelligence"]):
            response_text = "Artificial intelligence refers to computer systems capable of performing tasks that normally require human intelligence, like speech recognition, reasoning, and voice generation."

        # 4. Greetings & Conversational
        elif any(w in last_user_msg for w in ["who are you", "what is aura", "what are you", "your name"]):
            response_text = "I am Aura, a live streaming voice agent designed for natural, ultra-low latency human-to-AI voice conversations."
        elif any(w in last_user_msg for w in ["hello", "hi", "hey"]):
            response_text = "Hello there! I am Aura, your live streaming voice assistant. How can I help you today?"
        elif any(w in last_user_msg for w in ["doing good", "doing well", "i am good", "fine", "great"]):
            response_text = "I am glad to hear that! What would you like to discuss or test next?"
        elif any(w in last_user_msg for w in ["what can you do", "features", "capabilities"]):
            response_text = "I can talk with you in real time, answer questions with sub-500 millisecond latency, and support natural voice barge-in interruptions whenever you speak."
        elif any(w in last_user_msg for w in ["joke", "funny"]):
            response_text = "Why did the developer go broke? Because they used up all their cache!"
        elif any(w in last_user_msg for w in ["thank", "thanks"]):
            response_text = "You are very welcome! Ask me anything else anytime."
        elif any(w in last_user_msg for w in ["bye", "goodbye"]):
            response_text = "Goodbye! It was great talking with you. Have a wonderful day!"
        else:
            # Context-aware fallback based on question structure
            if last_user_msg.startswith(("why", "how", "what", "where", "who", "when", "can you", "is ")):
                response_text = f"That is a great question. In a live production setup with my Llama 3 API connected, I provide full in-depth answers across science, history, coding, and general knowledge. Ask me about the pipeline architecture or voice metrics!"
            else:
                response_text = f"I hear you! I am streaming with sub-500 millisecond response times. Feel free to ask me anything about how the live pipeline works or test barge-in interruptions."

        words = response_text.split(" ")
        for i, word in enumerate(words):
            token = word if i == len(words) - 1 else word + " "
            yield token
            await asyncio.sleep(0.015)
