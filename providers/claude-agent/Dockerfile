FROM python:3.12-slim

WORKDIR /app

# System deps (for web3 / eth-account native extensions)
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc \
    libgmp-dev \
 && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY *.py .

CMD ["python", "provider.py"]
