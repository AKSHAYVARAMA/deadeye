FROM python:3.11-slim

WORKDIR /app

COPY server.py ./
COPY public ./public

ENV HOST=0.0.0.0
ENV PORT=8000
EXPOSE 8000

CMD ["python", "server.py"]
