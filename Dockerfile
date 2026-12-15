FROM node:24-alpine

WORKDIR /app

COPY package.json ./
COPY src ./src
COPY public ./public
COPY bot ./bot
COPY db ./db

RUN mkdir -p /app/data

ENV PORT=3000
ENV DB_PATH=/app/data/coc_war_atlas.sqlite

EXPOSE 3000

CMD ["node", "src/atlas-main.mjs"]
