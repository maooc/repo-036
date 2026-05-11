FROM node:20

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci --include=dev

COPY prisma ./prisma/
RUN npx prisma generate

COPY . .

RUN npm run build \
    && git init \
    && git config user.email "docker@example.com" \
    && git config user.name "Docker Baseline" \
    && git add . \
    && git commit -m "Initial project state"

EXPOSE 3000

ENV DATABASE_URL="file:/app/data/webhooks.db"
ENV PORT="3000"
ENV HOST="0.0.0.0"

CMD ["sh", "-c", "mkdir -p /app/data && npx prisma db push --skip-generate && node dist/index.js"]