FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
RUN useradd --create-home --uid 10001 appuser
COPY code.zip /tmp/code.zip
RUN python -m zipfile -e /tmp/code.zip /app && rm /tmp/code.zip
RUN pip install --no-cache-dir -r requirements.txt
USER appuser
EXPOSE 10000
CMD ["sh","-c","uvicorn app:app --host 0.0.0.0 --port ${PORT:-10000} --proxy-headers --forwarded-allow-ips '*' --workers 1"]
