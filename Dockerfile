FROM node:24-slim

# Cài đặt Python3, pip và dùng pip cài đặt yt-dlp bản chuẩn
RUN apt-get update && \
    apt-get install -y python3 python3-pip ca-certificates && \
    pip3 install --no-cache-dir --break-system-packages --pre "yt-dlp[default]" && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
RUN npm install

COPY . .

EXPOSE 10000
CMD ["node", "server.js"]
