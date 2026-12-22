import re
from typing import AsyncGenerator, List

class SentenceBoundaryBuffer:
    """
    Sentence Boundary Buffering for ultra-low latency incremental TTS generation.
    Buffers incoming LLM token stream and splits on semantic clause/sentence boundaries.
    
    This reduces Time-To-First-Audio (TTFA) from ~2.5s down to <500ms by pipeline overlapping:
    TTS starts synthesizing the first sentence while the LLM continues generating later tokens.
    """
    
    # Regex splitting on full stops, question marks, exclamation marks, or colons followed by whitespace
    PRIMARY_SPLIT_REGEX = re.compile(r'([.?!:])(\s+)')
    # Secondary punctuation (commas, semicolons, dashes) used if token buffer exceeds threshold
    SECONDARY_SPLIT_REGEX = re.compile(r'([,;—\-])(\s+)')

    def __init__(self, min_clause_words: int = 4, max_buffer_words: int = 15, skip_code_blocks: bool = True):
        self.min_clause_words = min_clause_words
        self.max_buffer_words = max_buffer_words
        self.skip_code_blocks = skip_code_blocks
        self.buffer = ""
        self.in_code_block = False

    def reset(self):
        self.buffer = ""
        self.in_code_block = False

    def _extract_ready_prose(self, text: str) -> tuple[List[str], str]:
        """Splits complete primary sentences and over-threshold secondary clauses from prose."""
        ready_chunks: List[str] = []
        buf = text

        while True:
            match = self.PRIMARY_SPLIT_REGEX.search(buf)
            if match:
                split_idx = match.end()
                sentence = buf[:split_idx].strip()
                buf = buf[split_idx:]
                if sentence:
                    ready_chunks.append(sentence)
                continue

            words = buf.split()
            if len(words) >= self.max_buffer_words:
                sec_match = self.SECONDARY_SPLIT_REGEX.search(buf)
                if sec_match:
                    split_idx = sec_match.end()
                    clause = buf[:split_idx].strip()
                    buf = buf[split_idx:]
                    if clause:
                        ready_chunks.append(clause)
                    continue

            break

        return ready_chunks, buf

    def process_token(self, token: str) -> List[str]:
        """
        Appends a token to the buffer.
        Returns a list of complete sentences/clauses ready for TTS synthesis,
        while skipping fenced markdown blocks (such as ```mermaid diagrams).
        """
        self.buffer += token
        ready_chunks: List[str] = []

        if not self.skip_code_blocks:
            chunks, self.buffer = self._extract_ready_prose(self.buffer)
            return chunks

        while True:
            if self.in_code_block:
                close_idx = self.buffer.find("```")
                if close_idx != -1:
                    self.buffer = self.buffer[close_idx + 3:]
                    self.in_code_block = False
                    continue
                # Preserve only trailing 2 chars in case closing ``` spans the next token
                if len(self.buffer) > 2:
                    self.buffer = self.buffer[-2:]
                break

            open_idx = self.buffer.find("```")
            if open_idx != -1:
                prose_before = self.buffer[:open_idx]
                chunks, leftover = self._extract_ready_prose(prose_before)
                ready_chunks.extend(chunks)
                if leftover.strip():
                    ready_chunks.append(leftover.strip())
                self.buffer = self.buffer[open_idx + 3:]
                self.in_code_block = True
                continue

            # Keep trailing partial backticks unemitted in case ``` completes on next token
            trailing_ticks = len(self.buffer) - len(self.buffer.rstrip("`"))
            scannable = self.buffer[:-trailing_ticks] if trailing_ticks in (1, 2) else self.buffer
            tail = self.buffer[len(scannable):]
            chunks, leftover = self._extract_ready_prose(scannable)
            ready_chunks.extend(chunks)
            self.buffer = leftover + tail
            break

        return ready_chunks

    def flush(self) -> List[str]:
        """Flushes any remaining spoken prose when LLM generation finishes."""
        if self.skip_code_blocks and self.in_code_block:
            self.buffer = ""
            self.in_code_block = False
            return []

        remaining = self.buffer.strip()
        self.buffer = ""
        self.in_code_block = False
        if remaining and remaining != "`" * len(remaining):
            return [remaining]
        return []
