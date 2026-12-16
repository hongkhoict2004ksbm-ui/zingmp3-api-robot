FROM node:18-slim

# Cài đặt Python3 và yt-dlp (FFmpeg đã có sẵn qua gói npm ffmpeg-static)
RUN apt-get update && \
    apt-get install -y python3 curl ca-certificates && \
    curl -L https://github.com -o /usr/local/bin/yt-dlp && \
    chmod a+rx /usr/local/bin/yt-dlp && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
RUN npm install

COPY . .

EXPOSE 5555
CMD ["node", "server.js"]
