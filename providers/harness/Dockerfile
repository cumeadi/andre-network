FROM python:3.12-slim

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY harness.py .

ENV N_PROVIDERS=3
ENV N_CONSUMERS=2
ENV N_JOBS=20
ENV DEV_MODE=true

CMD python harness.py \
    --providers ${N_PROVIDERS} \
    --consumers ${N_CONSUMERS} \
    --jobs ${N_JOBS} \
    $([ "${DEV_MODE}" = "true" ] && echo "--dev" || echo "")
