const { spawn } = require('child_process');

function streamFromYoutube(query, res) {
    // 1. Dùng yt-dlp tìm link audio tốt nhất trên YouTube
    const ytdlp = spawn('yt-dlp', [
        '-f', 'bestaudio',
        '--default-search', 'ytsearch1',
        '-g', // Chỉ lấy đường dẫn stream trực tiếp
        query
    ]);

    let audioUrl = '';
    ytdlp.stdout.on('data', (data) => {
        audioUrl += data.toString().trim();
    });

    ytdlp.on('close', (code) => {
        if (code !== 0 || !audioUrl) {
            if (!res.headersSent) {
                res.status(404).json({ error: 'Không tìm thấy bài hát trên YouTube' });
            }
            return;
        }

        // 2. Dùng FFmpeg chuyển đổi sang MP3 hoặc Raw PCM tùy định dạng robot của bạn đang đọc
        // Ví dụ dưới đây xuất ra MP3 128kbps (nếu robot đọc MP3) 
        // Hoặc đổi thành ['-f', 's16le', '-ar', '16000', '-ac', '1'] nếu robot đọc Raw PCM
        const ffmpeg = spawn('ffmpeg', [
            '-reconnect', '1',
            '-reconnect_streamed', '1',
            '-reconnect_delay_max', '5',
            '-i', audioUrl,
            '-f', 'mp3',
            '-ab', '128k',
            'pipe:1'
        ]);

        res.setHeader('Content-Type', 'audio/mpeg');
        ffmpeg.stdout.pipe(res);

        // Dọn dẹp tiến trình khi robot ngắt kết nối (chuyển bài/tắt máy)
        res.on('close', () => {
            ffmpeg.kill('SIGKILL');
        });
    });
}

module.exports = { streamFromYoutube };
