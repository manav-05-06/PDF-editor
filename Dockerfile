FROM python:3.11-slim

WORKDIR /app

# Install Python dependencies
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy application code
COPY index.html main.py pdf_engine.py pdf_images.py browser_api.py ./
COPY static/ ./static/

# Create sessions directory
RUN mkdir -p .sessions

# On a shared server, delete documents unused for a day (local default: 30 days)
ENV SESSION_TTL_HOURS=24

EXPOSE 8000

CMD ["sh", "-c", "uvicorn main:app --host 0.0.0.0 --port ${PORT:-8000}"]
