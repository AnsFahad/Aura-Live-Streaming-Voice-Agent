# Aura: Live Streaming Voice Agent - Production Container
FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

# Install Python dependencies first for better layer caching
COPY requirements.txt .
RUN pip install --upgrade pip && pip install -r requirements.txt

# Copy application source and static frontend
COPY app/ ./app/
COPY static/ ./static/

EXPOSE 8000

# Single worker is required because ConnectionManager stores active WebSocket sessions in-memory.
# Uses $PORT when provided by platforms like Render, Railway, or Fly.io.
CMD ["sh", "-c", "uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8000} --workers 1"]
