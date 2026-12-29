FROM python:3.11-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    AU_HOST=0.0.0.0 \
    AU_PORT=8090 \
    AU_DATA_FILE=/data/hosts.json \
    AU_WEB_DIR=/app/web

RUN groupadd --system --gid 10001 universe \
    && useradd --system --uid 10001 --gid universe --no-create-home --shell /usr/sbin/nologin universe \
    && mkdir /app /data \
    && chown universe:universe /data
WORKDIR /app
COPY --chown=root:root server.py ./
COPY --chown=root:root web ./web
USER 10001:10001
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8090/api/health', timeout=3).read()" || exit 1
CMD ["python", "server.py"]
