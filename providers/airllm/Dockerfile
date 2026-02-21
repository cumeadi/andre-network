FROM python:3.12-slim

WORKDIR /app

# Build deps for torch + web3 native extensions
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc \
    g++ \
    libgmp-dev \
    curl \
    supervisor \
 && rm -rf /var/lib/apt/lists/*

# Install Python deps
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy source (wallet.py is shared from claude-agent)
COPY *.py .
COPY ../claude-agent/wallet.py ./wallet.py

# Supervisord config: run server + provider together
COPY supervisord.conf /etc/supervisor/conf.d/andre-airllm.conf

# AirLLM model cache volume
VOLUME ["/root/.airllm_models"]

# Expose AirLLM server port
EXPOSE 11435

ENV AIRLLM_CACHE_DIR=/root/.airllm_models

CMD ["supervisord", "-n", "-c", "/etc/supervisor/supervisord.conf"]
