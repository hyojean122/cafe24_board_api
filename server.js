const express = require('express');
const multer = require('multer');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const app = express();
const PORT = process.env.PORT || 3000;
const SERVICE_URL = process.env.SERVICE_URL || `http://localhost:${PORT}`;

app.use(cors());
app.use(express.json());
app.use(express.static('public'));

fs.mkdirSync('public/uploads', { recursive: true });

const storage = multer.diskStorage({
    destination: 'public/uploads/',
    filename: function(_req, file, cb) {
        const ext = path.extname(file.originalname);
        cb(null, Date.now() + ext);
    }
});

const upload = multer({
    storage: storage,
    limits: { fileSize: 5 * 1024 * 1024 }
});

function loadTokens() {
    if (fs.existsSync('tokens.json')) {
        const raw = fs.readFileSync('tokens.json', 'utf-8');
        return JSON.parse(raw);
    }
    return {
        access_token: process.env.ACCESS_TOKEN,
        expires_at: process.env.EXPIRES_AT,
        refresh_token: process.env.REFRESH_TOKEN,
        refresh_token_expires_at: process.env.REFRESH_TOKEN_EXPIRES_AT,
        client_id: process.env.CLIENT_ID,
        client_secret: process.env.CLIENT_SECRET,
        mall_id: process.env.MALL_ID,
        user_id: process.env.USER_ID,
        shop_no: process.env.SHOP_NO || '1',
        token_type: 'Bearer'
    };
}

function saveTokens(tokens) {
    fs.writeFileSync('tokens.json', JSON.stringify(tokens, null, 4), 'utf-8');
    updateRailwayVariables(tokens).catch(e =>
        console.error('Railway Variables 업데이트 실패:', e.message)
    );
}

async function updateRailwayVariables(tokens) {
    const { RAILWAY_API_TOKEN, RAILWAY_SERVICE_ID, RAILWAY_ENVIRONMENT_ID } = process.env;
    if (!RAILWAY_API_TOKEN || !RAILWAY_SERVICE_ID || !RAILWAY_ENVIRONMENT_ID) return;

    await axios.post(
        'https://backboard.railway.app/graphql/v2',
        {
            query: `mutation($input: VariableCollectionUpsertInput!) {
                variableCollectionUpsert(input: $input)
            }`,
            variables: {
                input: {
                    serviceId: RAILWAY_SERVICE_ID,
                    environmentId: RAILWAY_ENVIRONMENT_ID,
                    variables: {
                        ACCESS_TOKEN: tokens.access_token,
                        EXPIRES_AT: tokens.expires_at,
                        REFRESH_TOKEN: tokens.refresh_token,
                        REFRESH_TOKEN_EXPIRES_AT: tokens.refresh_token_expires_at
                    }
                }
            }
        },
        { headers: { Authorization: `Bearer ${RAILWAY_API_TOKEN}` } }
    );
    console.log('Railway Variables 업데이트 완료');
}

async function getValidAccessToken() {
    const tokens = loadTokens();
    const expiresAt = new Date(tokens.expires_at + '+09:00');
    const now = new Date();

    console.log('expires_at:', tokens.expires_at);
    console.log('now:', now.toISOString());
    console.log('토큰 유효 여부:', (expiresAt - now) > 60 * 1000);

    if ((expiresAt - now) > 60 * 1000) {
        return tokens;
    }

    console.log('access_token 만료 — refresh_token으로 갱신 중...');

    const { mall_id, client_id, client_secret, refresh_token } = tokens;

    if (!client_secret) {
        throw new Error('client_secret이 없습니다. Railway Variables에 CLIENT_SECRET을 등록하세요.');
    }

    const credential = Buffer.from(`${client_id}:${client_secret}`).toString('base64');

    const response = await axios.post(
        `https://${mall_id}.cafe24api.com/api/v2/oauth/token`,
        `grant_type=refresh_token&refresh_token=${refresh_token}`,
        {
            headers: {
                'Authorization': `Basic ${credential}`,
                'Content-Type': 'application/x-www-form-urlencoded'
            }
        }
    );

    const data = response.data;

    const updated = {
        ...tokens,
        access_token: data.access_token,
        expires_at: data.expires_at,
        refresh_token: data.refresh_token,
        refresh_token_expires_at: data.refresh_token_expires_at,
        issued_at: data.issued_at
    };

    saveTokens(updated);
    console.log('토큰 갱신 완료. 새 만료 시각:', data.expires_at);

    return updated;
}

app.post('/upload', upload.single('business_license'), async (req, res) => {
    try {
        const file = req.file;
        const { member_id } = req.body;

        if (!file) {
            return res.status(400).json({ message: '파일이 업로드되지 않았습니다.' });
        }
        if (!member_id) {
            return res.status(400).json({ message: '아이디를 입력해주세요.' });
        }

        console.log('--- 요청 수신 ---');
        console.log('member_id:', member_id);
        console.log('file:', file?.originalname, file?.mimetype, file?.size, 'bytes');

        const tokens = await getValidAccessToken();
        console.log('tokens.mall_id:', tokens.mall_id);
        console.log('process.env.MALL_ID:', process.env.MALL_ID);
        const { access_token, mall_id, shop_no } = tokens;

        const fileUrl = `${SERVICE_URL}/uploads/${file.filename}`;

        const url = `https://${mall_id}.cafe24api.com/api/v2/admin/boards/5/articles`;

        const rawIp = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1';
        const clientIp = rawIp === '::1' ? '211.179.11.100' : rawIp.replace(/^::ffff:/, '');

        const payload = {
            shop_no: shop_no || 1,
            requests: [
                {
                    writer: member_id,
                    title: `[사업자등록증] ${member_id}`,
                    content: `회원 ${member_id}님이 사업자등록증을 제출했습니다.`,
                    client_ip: clientIp,
                    attach_file_urls: [
                        { name: file.originalname, url: fileUrl }
                    ]
                }
            ]
        };

        console.log('Cafe24 요청 URL:', url);
        console.log('Cafe24 요청 payload:', JSON.stringify(payload, null, 2));

        const response = await axios.post(url, payload, {
            headers: {
                'Authorization': `Bearer ${access_token}`,
                'X-Cafe24-Api-Version': '2024-12-01',
                'Content-Type': 'application/json'
            }
        });

        fs.unlinkSync(file.path);

        res.status(200).json({
            message: '게시판 글 작성 완료!',
            article_no: response.data.article?.article_no
        });

    } catch (error) {
        if (req.file?.path) fs.unlinkSync(req.file.path);
        console.error('오류:', error.response?.data || error.message);

        const status = error.response?.status;
        if (status === 403) {
            return res.status(403).json({ message: '권한 없음 — 토큰에 mall.write_community scope 필요' });
        }
        res.status(500).json({ message: '서버 오류', detail: error.response?.data || error.message });
    }
});

const TWELVE_DAYS_MS = 12 * 24 * 60 * 60 * 1000;
setInterval(async () => {
    try {
        console.log('토큰 갱신 스케줄러 실행...');
        await getValidAccessToken();
    } catch (e) {
        console.error('스케줄러 토큰 갱신 실패:', e.message);
    }
}, TWELVE_DAYS_MS);

app.listen(PORT, () => {
    console.log(`서버 실행 중: http://localhost:${PORT}`);
});
