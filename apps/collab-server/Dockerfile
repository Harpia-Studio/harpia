FROM node:26-alpine

WORKDIR /app
RUN corepack enable

COPY package.json ./
RUN pnpm install --prod --no-lockfile

COPY src ./src

ENV HARPIA_COLLAB_HOST=0.0.0.0
ENV HARPIA_COLLAB_PORT=4773
ENV HARPIA_COLLAB_DB=/data/collab.sqlite

VOLUME ["/data"]
EXPOSE 4773

CMD ["node", "src/bin.ts"]
