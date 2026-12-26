import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { fileURLToPath } from 'url';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

function getMercadoPagoAccessToken() {
    return String(process.env.MERCADO_PAGO_ACCESS_TOKEN || '').trim();
}

function getMercadoPagoPublicKey() {
    return String(process.env.MERCADO_PAGO_PUBLIC_KEY || 'APP_USR-2dc3e363-b4c1-43ca-a796-6466d7b3caf0').trim();
}

function requireMercadoPagoAccessToken(res) {
    const token = getMercadoPagoAccessToken();
    if (!token) {
        res.status(503).json({
            error: 'Gateway de pagamento não configurado no servidor (MERCADO_PAGO_ACCESS_TOKEN ausente).'
        });
        return null;
    }
    return token;
}

/**
 * Carrega as credenciais do Firebase Admin SDK a partir de (em ordem):
 *  1. Variável de ambiente FIREBASE_SERVICE_ACCOUNT (JSON puro ou Base64) - recomendado no Render
 *  2. Secret File do Render em /etc/secrets/serviceAccountKey.json
 *  3. Arquivo local serviceAccountKey.json (desenvolvimento)
 */
function loadServiceAccount() {
    const envValue = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
    if (envValue) {
        try {
            const raw = envValue.startsWith('{') ? envValue : Buffer.from(envValue, 'base64').toString('utf8');
            return JSON.parse(raw);
        } catch (e) {
            console.warn('⚠️ FIREBASE_SERVICE_ACCOUNT inválida (use o JSON da chave ou o JSON em Base64):', e.message);
        }
    }
    const candidatePaths = [
        '/etc/secrets/serviceAccountKey.json',
        path.join(__dirname, 'serviceAccountKey.json')
    ];
    for (const candidate of candidatePaths) {
        try {
            if (fs.existsSync(candidate)) {
                return JSON.parse(fs.readFileSync(candidate, 'utf8'));
            }
        } catch (e) {
            console.warn(`⚠️ Falha ao ler ${candidate}:`, e.message);
        }
    }
    return null;
}

// Configuração opcional do Firebase Admin SDK caso as credenciais estejam disponíveis
let db = null;
let adminAuth = null;
let adminMessaging = null;
let adminFieldValue = null;
try {
    const serviceAccount = loadServiceAccount();
    if (serviceAccount) {
        const { default: admin } = await import('firebase-admin');
        if (!admin.apps.length) {
            admin.initializeApp({
                credential: admin.credential.cert(serviceAccount)
            });
        }
        db = admin.firestore();
        adminAuth = admin.auth();
        adminMessaging = admin.messaging();
        adminFieldValue = admin.firestore.FieldValue;
        console.log('✅ Firebase Admin SDK conectado com sucesso ao projeto:', serviceAccount.project_id);
    } else {
        console.warn('⚠️ Credenciais do Firebase Admin não encontradas: notificações push de chamadas ficarão desativadas.');
    }
} catch (err) {
    console.warn('⚠️ Firebase Admin SDK não inicializado:', err.message);
}

app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Private-Network', 'true');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With, X-Idempotency-Key');
    if (req.method === 'OPTIONS') {
        return res.sendStatus(204);
    }
    next();
});

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Compressão HTTP leve nativa (Brotli / Gzip) sem dependências extras
const COMPRESSIBLE_CONTENT_TYPE_RE = /^(text\/|application\/(json|javascript|xml|xhtml\+xml)|image\/svg\+xml)/i;
app.use((req, res, next) => {
    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    const useBr = /\bbr\b/i.test(acceptEncoding) && typeof zlib.brotliCompressSync === 'function';
    const useGzip = /\bgzip\b/i.test(acceptEncoding);
    if ((!useBr && !useGzip) || req.method === 'HEAD') return next();

    const origSend = res.send.bind(res);
    res.send = (body) => {
        try {
            if (res.headersSent || res.getHeader('Content-Encoding')) {
                return origSend(body);
            }
            const ct = String(res.getHeader('Content-Type') || '');
            if (ct.includes('text/event-stream')) return origSend(body);
            let buf = null;
            if (Buffer.isBuffer(body)) {
                buf = body;
            } else if (typeof body === 'string') {
                buf = Buffer.from(body, 'utf8');
            } else if (body && typeof body === 'object') {
                if (!ct) res.setHeader('Content-Type', 'application/json; charset=utf-8');
                buf = Buffer.from(JSON.stringify(body), 'utf8');
            }
            const finalCt = String(res.getHeader('Content-Type') || '');
            if (!buf || buf.length <= 1024 || !COMPRESSIBLE_CONTENT_TYPE_RE.test(finalCt)) {
                return origSend(body);
            }
            const compressed = useBr
                ? zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
                : zlib.gzipSync(buf, { level: 6 });
            res.setHeader('Content-Encoding', useBr ? 'br' : 'gzip');
            res.setHeader('Vary', 'Accept-Encoding');
            res.removeHeader('Content-Length');
            return origSend(compressed);
        } catch (_) {
            return origSend(body);
        }
    };
    next();
});

const DIST_STATIC_DIR = path.join(__dirname, 'dist');
const PUBLIC_STATIC_DIR = path.join(__dirname, 'public');
const STATIC_ROOT = fs.existsSync(path.join(DIST_STATIC_DIR, 'index.html')) ? DIST_STATIC_DIR : PUBLIC_STATIC_DIR;

app.use(express.static(STATIC_ROOT, {
    setHeaders: (res, filePath) => {
        const normalized = filePath.replace(/\\/g, '/').toLowerCase();
        if (normalized.endsWith('/sw.js') || normalized.endsWith('/manifest.json') || normalized.endsWith('/version.json') || normalized.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        } else if (normalized.endsWith('.js') || normalized.endsWith('.css') || normalized.endsWith('.ico') || normalized.includes('/icons/') || normalized.includes('/sounds/')) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
    }
}));

/**
 * Função utilitária para ativar VIP de 30 dias para um usuário no Firestore
 */
async function activateUserVipInFirestore(uid, paymentId, paymentType = 'pix') {
    if (!uid || !paymentId) return { alreadyCredited: false, skipped: true, serverCredited: false };
    const safeUid = String(uid);
    const safePaymentId = String(paymentId);
    const now = Date.now();
    const vipExpiresAt = now + (30 * 24 * 60 * 60 * 1000); // 30 dias a partir da confirmação

    if (!db) {
        return { alreadyCredited: false, serverCredited: false, vipExpiresAt };
    }

    try {
        const payRef = db.collection('vip_payments').doc(safePaymentId);
        const existingSnap = await payRef.get();
        if (existingSnap.exists && existingSnap.data()?.credited === true) {
            const existing = existingSnap.data() || {};
            return {
                alreadyCredited: true,
                serverCredited: true,
                vipExpiresAt: Number(existing.vipExpiresAt || vipExpiresAt)
            };
        }

        await payRef.set({
            uid: safeUid,
            paymentId: safePaymentId,
            amount: 30.00,
            status: 'approved',
            credited: true,
            paymentType,
            approvedAt: now,
            vipExpiresAt: vipExpiresAt
        }, { merge: true });

        await db.collection('users').doc(safeUid).set({
            isVip: true,
            isVerified: true,
            vipStatus: 'active',
            vipExpiresAt: vipExpiresAt,
            vipLastPaymentId: safePaymentId,
            vipLastPaymentDate: now,
            vipPaymentType: paymentType,
            vipRequestStatus: 'approved'
        }, { merge: true });

        await db.collection('vip_requests').doc(safeUid).set({
            uid: safeUid,
            status: 'approved',
            sealStatus: 'active',
            paymentStatus: 'paid',
            paid: true,
            paymentId: safePaymentId,
            paymentType,
            paidAt: now,
            approvedAt: now,
            vipExpiresAt
        }, { merge: true });

        await db.collection('notifications').add({
            toUid: safeUid,
            type: 'vip',
            title: 'Selo VIP Ativado! ⭐',
            message: 'Seu pagamento de R$ 30,00 foi aprovado! Seu Selo de Verificado VIP foi ativado com sucesso pelos próximos 30 dias.',
            read: false,
            createdAt: now,
            author: 'VORTEX VIP'
        }).catch(() => {});

        console.log(`[VIP] Ativado com sucesso para UID ${safeUid} até ${new Date(vipExpiresAt).toISOString()}`);
        return { alreadyCredited: false, serverCredited: true, vipExpiresAt };
    } catch (e) {
        console.error('[VIP] Erro ao salvar ativação no Firestore:', e);
        return { alreadyCredited: false, serverCredited: false, error: e.message };
    }
}

const DEFAULT_CHANNEL_MEMBER_FEE_PERCENT = 20;
const DEFAULT_USER_STORAGE_LIMIT_BYTES = 15 * 1024 * 1024 * 1024;
const STORAGE_UPGRADE_EXTRA_BYTES = 15 * 1024 * 1024 * 1024;
const STORAGE_UPGRADE_PRICE_BRL = 20.00;

const LIVE_COIN_PACKS = {
    100: { coins: 100, amount: 4.99, label: '100 Moedas de Ouro' },
    500: { coins: 500, amount: 19.99, label: '500 Moedas de Ouro' },
    1500: { coins: 1500, amount: 49.99, label: '1.500 Moedas de Ouro' }
};

const LIVE_PRO_STORAGE_EXTRA_BYTES = 10 * 1024 * 1024 * 1024;

const LIVE_SUBSCRIPTION_PLANS = {
    PRO: {
        tier: 'PRO',
        amount: 19.90,
        label: 'Plano PRO VORTEX (+10 GB Armazenamento p/ Live + Alcançar mais pessoas + 500 Moedas/mês)',
        monthlyCoins: 500,
        extraLiveStorageBytes: LIVE_PRO_STORAGE_EXTRA_BYTES
    },
    VIP: {
        tier: 'VIP',
        amount: 49.90,
        label: 'Plano VIP VORTEX (Selo Verificado Dourado + Suporte Vortex VIP + Conteúdo Exclusivo)',
        monthlyCoins: 0,
        extraLiveStorageBytes: 0
    }
};

const SCRATCHCARD_PACK_QTY = 10;
const SCRATCHCARD_PACK_PRICE_BRL = 5.00;
const SCRATCHCARD_PACK_LABEL = 'Pacote 10 Raspadinhas VORTEX VIP Milionária';

const CHEST_DEPOSIT_PACKS = {
    10: { amount: 10.00, label: 'Depósito Baú/Tigrinho R$ 10,00' },
    20: { amount: 20.00, label: 'Depósito Baú/Tigrinho R$ 20,00' },
    30: { amount: 30.00, label: 'Depósito Baú/Tigrinho R$ 30,00' }
};

function normalizeChannelMemberFeePercent(raw) {
    if (raw === undefined || raw === null || raw === '') return DEFAULT_CHANNEL_MEMBER_FEE_PERCENT;
    const num = Number(raw);
    if (!Number.isFinite(num)) return DEFAULT_CHANNEL_MEMBER_FEE_PERCENT;
    return Math.min(50, Math.max(0, Math.round(num)));
}

function calculateChannelMembershipSplit(grossAmount, feePercent = DEFAULT_CHANNEL_MEMBER_FEE_PERCENT) {
    const gross = Math.round(Math.max(0, Number(grossAmount) || 0) * 100) / 100;
    const pct = normalizeChannelMemberFeePercent(feePercent);
    const platformFee = Math.round((gross * (pct / 100)) * 100) / 100;
    const creatorNet = Math.round((gross - platformFee) * 100) / 100;
    return { grossAmount: gross, feePercent: pct, platformFee, creatorNet };
}

async function getChannelMemberFeePercentFromFirestore() {
    if (!db) return DEFAULT_CHANNEL_MEMBER_FEE_PERCENT;
    try {
        const cfgSnap = await db.collection('system').doc('channel_membership_config').get();
        if (cfgSnap.exists) {
            return normalizeChannelMemberFeePercent(cfgSnap.data()?.feePercent);
        }
    } catch (_) {}
    return DEFAULT_CHANNEL_MEMBER_FEE_PERCENT;
}

/**
 * Ativa a assinatura Seja Membro do canal após pagamento Pix confirmado (idempotente + split com taxa)
 */
async function activateChannelMembershipInFirestore(channelOwnerUid, subscriberUid, paymentId, amount, extra = {}) {
    if (!channelOwnerUid || !subscriberUid || !paymentId) return { alreadyCredited: false, skipped: true };
    const tier = extra.tier === 'superfan' ? 'superfan' : 'member';
    const isSuperFanTier = tier === 'superfan';
    const now = Date.now();
    const expiresAt = now + (30 * 24 * 60 * 60 * 1000);
    const feePercent = extra.feePercent !== undefined
        ? normalizeChannelMemberFeePercent(extra.feePercent)
        : await getChannelMemberFeePercentFromFirestore();
    const { grossAmount, platformFee, creatorNet } = calculateChannelMembershipSplit(amount, feePercent);

    if (!db) return { alreadyCredited: false, tier, fanRank: isSuperFanTier ? 1 : 0, expiresAt, grossAmount, feePercent, platformFee, creatorNet };

    try {
        const payRef = db.collection('channel_member_payments').doc(String(paymentId));
        const existingSnap = await payRef.get();
        if (existingSnap.exists && existingSnap.data()?.credited === true) {
            return {
                alreadyCredited: true,
                tier: existingSnap.data().tier || tier,
                fanRank: existingSnap.data().fanRank || 0,
                expiresAt: existingSnap.data().expiresAt || expiresAt,
                grossAmount: existingSnap.data().grossAmount || grossAmount,
                feePercent: existingSnap.data().feePercent ?? feePercent,
                platformFee: existingSnap.data().platformFee ?? platformFee,
                creatorNet: existingSnap.data().creatorNet ?? creatorNet
            };
        }

        let fanRank = 0;
        if (isSuperFanTier) {
            try {
                const ownerSnap = await db.collection('users').doc(channelOwnerUid).get();
                if (ownerSnap.exists) {
                    const oData = ownerSnap.data() || {};
                    const existingSubRank = Number(oData.channelSuperFanSubscriptions?.[subscriberUid]?.rank || 0);
                    if (existingSubRank > 0) {
                        fanRank = existingSubRank;
                    } else {
                        const sfArr = Array.isArray(oData.channelSuperFans) ? oData.channelSuperFans.filter(Boolean) : [];
                        const pos = sfArr.indexOf(subscriberUid);
                        fanRank = pos >= 0 ? pos + 1 : sfArr.length + 1;
                    }
                } else {
                    fanRank = 1;
                }
            } catch (_) {
                fanRank = 1;
            }
        }

        await payRef.set({
            paymentId: String(paymentId),
            tier,
            ...(isSuperFanTier ? { fanRank } : {}),
            channelOwnerUid,
            subscriberUid,
            subscriberName: String(extra.subscriberName || ''),
            channelName: String(extra.channelName || ''),
            amount: grossAmount,
            grossAmount,
            feePercent,
            platformFee,
            creatorNet,
            status: 'approved',
            credited: true,
            approvedAt: now,
            expiresAt
        }, { merge: true });

        const ownerUpdates = isSuperFanTier
            ? {
                channelSuperFans: adminFieldValue ? adminFieldValue.arrayUnion(subscriberUid) : [subscriberUid],
                [`channelSuperFanSubscriptions.${subscriberUid}`]: {
                    uid: subscriberUid,
                    tier: 'superfan',
                    rank: fanRank,
                    paymentId: String(paymentId),
                    amount: grossAmount,
                    creatorNet,
                    feePercent,
                    platformFee,
                    startedAt: now,
                    expiresAt
                }
            }
            : {
                channelMembers: adminFieldValue ? adminFieldValue.arrayUnion(subscriberUid) : [subscriberUid],
                [`channelMemberSubscriptions.${subscriberUid}`]: {
                    uid: subscriberUid,
                    tier: 'member',
                    paymentId: String(paymentId),
                    amount: grossAmount,
                    creatorNet,
                    feePercent,
                    platformFee,
                    startedAt: now,
                    expiresAt
                }
            };
        if (creatorNet > 0 && adminFieldValue) {
            ownerUpdates.channelMemberEarningsBalance = adminFieldValue.increment(creatorNet);
            ownerUpdates.channelMemberEarningsTotal = adminFieldValue.increment(creatorNet);
        }
        if (grossAmount > 0 && adminFieldValue) {
            ownerUpdates.channelMemberGrossTotal = adminFieldValue.increment(grossAmount);
        }
        if (platformFee > 0 && adminFieldValue) {
            ownerUpdates.channelMemberPlatformFeeTotal = adminFieldValue.increment(platformFee);
        }
        if (adminFieldValue) {
            ownerUpdates.channelMemberPaidCount = adminFieldValue.increment(1);
        }

        await db.collection('users').doc(channelOwnerUid).set(ownerUpdates, { merge: true });

        if (adminFieldValue) {
            await db.collection('system').doc('channel_membership_stats').set({
                totalGross: adminFieldValue.increment(grossAmount),
                totalPlatformFee: adminFieldValue.increment(platformFee),
                totalCreatorNet: adminFieldValue.increment(creatorNet),
                totalPayments: adminFieldValue.increment(1),
                updatedAt: now
            }, { merge: true }).catch(() => {});
        }

        await db.collection('notifications').add({
            toUid: subscriberUid,
            type: isSuperFanTier ? 'channel_superfan' : 'channel_membership',
            title: isSuperFanTier ? `Super Fã #${fanRank} Liberado! 🏆` : 'Seja Membro Liberado! 👑',
            message: isSuperFanTier
                ? `Seu pagamento Pix foi aprovado! Você agora é Super Fã (Fã ${fanRank} 🏆) do canal${extra.channelName ? ` "${extra.channelName}"` : ''} pelos próximos 30 dias.`
                : `Seu pagamento Pix foi aprovado! Você agora é membro do canal${extra.channelName ? ` "${extra.channelName}"` : ''} pelos próximos 30 dias.`,
            read: false,
            createdAt: now,
            author: 'VORTEX VIP'
        }).catch(() => {});

        await db.collection('notifications').add({
            toUid: channelOwnerUid,
            type: isSuperFanTier ? 'channel_superfan_earning' : 'channel_membership_earning',
            title: isSuperFanTier ? 'Novo Super Fã Pago via Pix! 🏆' : 'Novo Membro Pago via Pix! 💰',
            message: `${extra.subscriberName || 'Um visitante'} assinou o ${isSuperFanTier ? `Super Fã (Fã ${fanRank} 🏆)` : 'Seja Membro'} por R$ ${grossAmount.toFixed(2).replace('.', ',')} — líquido creditado: R$ ${creatorNet.toFixed(2).replace('.', ',')} (taxa plataforma ${feePercent}%).`,
            read: false,
            createdAt: now,
            author: 'VORTEX VIP'
        }).catch(() => {});

        return { alreadyCredited: false, tier, fanRank, expiresAt, grossAmount, feePercent, platformFee, creatorNet };
    } catch (e) {
        console.error('[CHANNEL MEMBER] Erro ao ativar membro no Firestore:', e);
        return { alreadyCredited: false, tier, error: e.message };
    }
}

/**
 * Libera +15 GB cumulativos de armazenamento na conta após pagamento Pix de R$ 20,00 (idempotente)
 */
async function activateUserStorageUpgradeInFirestore(uid, paymentId, amount = STORAGE_UPGRADE_PRICE_BRL) {
    if (!uid || !paymentId) return { alreadyCredited: false, skipped: true };
    const safeUid = String(uid);
    const safePaymentId = String(paymentId);
    const now = Date.now();
    const resolvedAmount = Number(amount || STORAGE_UPGRADE_PRICE_BRL);

    if (!db) {
        return {
            alreadyCredited: false,
            alreadyCredited: false,
            serverCredited: false,
            addedBytes: STORAGE_UPGRADE_EXTRA_BYTES,
            newBonusBytes: STORAGE_UPGRADE_EXTRA_BYTES,
            newLimitBytes: DEFAULT_USER_STORAGE_LIMIT_BYTES + STORAGE_UPGRADE_EXTRA_BYTES
        };
    }

    try {
        const payRef = db.collection('storage_upgrade_payments').doc(safePaymentId);
        const existingSnap = await payRef.get();
        if (existingSnap.exists && existingSnap.data()?.credited === true) {
            const existing = existingSnap.data() || {};
            return {
                alreadyCredited: true,
                serverCredited: true,
                addedBytes: Number(existing.addedBytes || STORAGE_UPGRADE_EXTRA_BYTES),
                newBonusBytes: Number(existing.newBonusBytes || STORAGE_UPGRADE_EXTRA_BYTES),
                newLimitBytes: Number(existing.newLimitBytes || (DEFAULT_USER_STORAGE_LIMIT_BYTES + STORAGE_UPGRADE_EXTRA_BYTES)),
                upgradeCount: Number(existing.upgradeCount || 1)
            };
        }

        const userRef = db.collection('users').doc(safeUid);
        const userSnap = await userRef.get();
        const userData = userSnap.exists ? (userSnap.data() || {}) : {};
        const prevBonus = Math.max(0, Number(userData.storageBonusBytes || 0));
        const prevCount = Math.max(0, Number(userData.storageUpgradeCount || 0));
        const newBonusBytes = prevBonus + STORAGE_UPGRADE_EXTRA_BYTES;
        const newLimitBytes = DEFAULT_USER_STORAGE_LIMIT_BYTES + newBonusBytes;
        const newUpgradeCount = prevCount + 1;

        await payRef.set({
            paymentId: safePaymentId,
            uid: safeUid,
            amount: resolvedAmount,
            addedBytes: STORAGE_UPGRADE_EXTRA_BYTES,
            newBonusBytes,
            newLimitBytes,
            upgradeCount: newUpgradeCount,
            status: 'approved',
            credited: true,
            approvedAt: now
        }, { merge: true });

        await userRef.set({
            storageBonusBytes: newBonusBytes,
            storageLimitBytes: newLimitBytes,
            storageUpgradeCount: newUpgradeCount,
            lastStorageUpgradeAt: now,
            lastStoragePaymentId: safePaymentId
        }, { merge: true });

        const totalLimitGb = Math.round(newLimitBytes / (1024 * 1024 * 1024));
        await db.collection('notifications').add({
            toUid: safeUid,
            type: 'storage_upgrade',
            title: 'Mais 15 GB Liberados! 💾',
            message: `Seu pagamento Pix de R$ ${resolvedAmount.toFixed(2).replace('.', ',')} foi aprovado! Seu limite de armazenamento na VORTEX VIP agora é de ${totalLimitGb} GB.`,
            read: false,
            createdAt: now,
            author: 'VORTEX VIP'
        }).catch(() => {});

        return {
            alreadyCredited: false,
            serverCredited: true,
            addedBytes: STORAGE_UPGRADE_EXTRA_BYTES,
            newBonusBytes,
            newLimitBytes,
            upgradeCount: newUpgradeCount
        };
    } catch (e) {
        console.error('[STORAGE UPGRADE] Erro ao ativar armazenamento extra no Firestore:', e);
        return { alreadyCredited: false, serverCredited: false, error: e.message };
    }
}

/**
 * Credita Moedas de Ouro compradas com dinheiro real via Pix na conta do usuário (idempotente)
 */
async function activateLiveCoinsPurchaseInFirestore(uid, paymentId, coins, amount) {
    if (!uid || !paymentId) return { alreadyCredited: false, skipped: true };
    const safeUid = String(uid);
    const safePaymentId = String(paymentId);
    const pack = LIVE_COIN_PACKS[Number(coins)] || null;
    const resolvedCoins = Number(pack ? pack.coins : coins || 0);
    const resolvedAmount = Number(pack ? pack.amount : amount || 0);
    if (resolvedCoins <= 0) return { alreadyCredited: false, skipped: true };
    const now = Date.now();

    if (!db) {
        return {
            alreadyCredited: false,
            serverCredited: false,
            coins: resolvedCoins,
            amount: resolvedAmount,
            newBalance: resolvedCoins
        };
    }

    try {
        const payRef = db.collection('live_coins_payments').doc(safePaymentId);
        const existingSnap = await payRef.get();
        if (existingSnap.exists && existingSnap.data()?.credited === true) {
            const existing = existingSnap.data() || {};
            return {
                alreadyCredited: true,
                serverCredited: true,
                coins: Number(existing.coins || resolvedCoins),
                amount: Number(existing.amount || resolvedAmount),
                newBalance: Number(existing.newBalance || resolvedCoins)
            };
        }

        const userRef = db.collection('users').doc(safeUid);
        const userSnap = await userRef.get();
        const userData = userSnap.exists ? (userSnap.data() || {}) : {};
        const prevBalance = Math.max(0, Number(userData.liveCoinsBalance || 0));
        const newBalance = prevBalance + resolvedCoins;

        await payRef.set({
            paymentId: safePaymentId,
            uid: safeUid,
            coins: resolvedCoins,
            amount: resolvedAmount,
            newBalance,
            status: 'approved',
            credited: true,
            approvedAt: now
        }, { merge: true });

        await userRef.set({
            liveCoinsBalance: newBalance,
            lastLiveCoinsPurchaseAt: now,
            lastLiveCoinsPaymentId: safePaymentId
        }, { merge: true });

        await db.collection('notifications').add({
            toUid: safeUid,
            type: 'live_coins_purchase',
            title: `+${resolvedCoins} Moedas de Ouro Creditadas! 🪙`,
            message: `Seu pagamento Pix de R$ ${resolvedAmount.toFixed(2).replace('.', ',')} foi aprovado! Seu saldo agora é de ${newBalance} Moedas de Ouro na VORTEX VIP.`,
            read: false,
            createdAt: now,
            author: 'VORTEX VIP'
        }).catch(() => {});

        return {
            alreadyCredited: false,
            serverCredited: true,
            coins: resolvedCoins,
            amount: resolvedAmount,
            newBalance
        };
    } catch (e) {
        console.error('[LIVE COINS PIX] Erro ao creditar moedas no Firestore:', e);
        return { alreadyCredited: false, serverCredited: false, error: e.message };
    }
}

/**
 * Credita Pacote de 10 Raspadinhas VORTEX VIP Milionária após pagamento Pix aprovado (idempotente)
 */
async function activateScratchcardPackInFirestore(uid, paymentId, qty = SCRATCHCARD_PACK_QTY, amount = SCRATCHCARD_PACK_PRICE_BRL) {
    if (!uid || !paymentId) return { alreadyCredited: false, skipped: true };
    const safeUid = String(uid);
    const safePaymentId = String(paymentId);
    const resolvedQty = Math.max(1, Math.round(Number(qty || SCRATCHCARD_PACK_QTY)));
    const resolvedAmount = Number(amount || SCRATCHCARD_PACK_PRICE_BRL);
    const now = Date.now();

    if (!db) {
        return {
            alreadyCredited: false,
            serverCredited: false,
            qty: resolvedQty,
            amount: resolvedAmount,
            newBalance: resolvedQty
        };
    }

    try {
        const payRef = db.collection('scratchcard_payments').doc(safePaymentId);
        const existingSnap = await payRef.get();
        if (existingSnap.exists && existingSnap.data()?.credited === true) {
            const existing = existingSnap.data() || {};
            return {
                alreadyCredited: true,
                serverCredited: true,
                qty: Number(existing.qty || resolvedQty),
                amount: Number(existing.amount || resolvedAmount),
                newBalance: Number(existing.newBalance || resolvedQty)
            };
        }

        const userRef = db.collection('users').doc(safeUid);
        const userSnap = await userRef.get();
        const userData = userSnap.exists ? (userSnap.data() || {}) : {};
        const prevBalance = Math.max(0, Math.floor(Number(userData.scratchcardPaidBalance || 0)));
        const newBalance = prevBalance + resolvedQty;

        await payRef.set({
            paymentId: safePaymentId,
            uid: safeUid,
            qty: resolvedQty,
            amount: resolvedAmount,
            newBalance,
            status: 'approved',
            credited: true,
            approvedAt: now
        }, { merge: true });

        await userRef.set({
            scratchcardPaidBalance: newBalance,
            lastScratchcardPurchaseAt: now,
            lastScratchcardPaymentId: safePaymentId
        }, { merge: true });

        await db.collection('notifications').add({
            toUid: safeUid,
            type: 'scratchcard_purchase',
            title: `+${resolvedQty} Raspadinhas Milionárias Creditadas! 🎫`,
            message: `Seu pagamento Pix de R$ ${resolvedAmount.toFixed(2).replace('.', ',')} foi aprovado! Você recebeu ${resolvedQty} Raspadinhas VORTEX VIP Milionária (prêmio de R$ 0,50 por raspadinha premiada).`,
            read: false,
            createdAt: now,
            author: 'VORTEX VIP'
        }).catch(() => {});

        return {
            alreadyCredited: false,
            serverCredited: true,
            qty: resolvedQty,
            amount: resolvedAmount,
            newBalance
        };
    } catch (e) {
        console.error('[SCRATCHCARD PIX] Erro ao creditar raspadinhas no Firestore:', e);
        return { alreadyCredited: false, serverCredited: false, error: e.message };
    }
}

/**
 * Credita depósito em dinheiro real (R$ 10 / R$ 20 / R$ 30) para o Baú / Tigrinho VIP (idempotente)
 */
async function activateChestDepositInFirestore(uid, paymentId, amount = 10.00) {
    if (!uid || !paymentId) return { alreadyCredited: false, skipped: true };
    const safeUid = String(uid);
    const safePaymentId = String(paymentId);
    const resolvedAmount = Math.round((Number(amount) || 0) * 100) / 100;
    const now = Date.now();

    if (!db) {
        return {
            alreadyCredited: false,
            serverCredited: false,
            amount: resolvedAmount,
            newDepositBalance: resolvedAmount,
            newDepositedTotal: resolvedAmount,
            refundableDepositBalance: resolvedAmount
        };
    }

    try {
        const payRef = db.collection('chest_deposit_payments').doc(safePaymentId);
        const existingSnap = await payRef.get();
        if (existingSnap.exists && existingSnap.data()?.credited === true) {
            const existing = existingSnap.data() || {};
            return {
                alreadyCredited: true,
                serverCredited: true,
                amount: Number(existing.amount || resolvedAmount),
                newDepositBalance: Number(existing.newDepositBalance ?? resolvedAmount),
                newDepositedTotal: Number(existing.newDepositedTotal ?? resolvedAmount),
                refundableDepositBalance: Number(existing.refundableDepositBalance ?? resolvedAmount)
            };
        }

        const userRef = db.collection('users').doc(safeUid);
        const userSnap = await userRef.get();
        const userData = userSnap.exists ? (userSnap.data() || {}) : {};
        const prevDepositBalance = Math.max(0, Math.round((Number(userData.tigrinhoDepositBalance) || 0) * 100) / 100);
        const prevDepositedTotal = Math.max(0, Math.round((Number(userData.tigrinhoDepositedTotal) || 0) * 100) / 100);
        const prevRefundable = Math.max(0, Math.round((Number(userData.refundableDepositBalance) || 0) * 100) / 100);

        const newDepositBalance = Math.round((prevDepositBalance + resolvedAmount) * 100) / 100;
        const newDepositedTotal = Math.round((prevDepositedTotal + resolvedAmount) * 100) / 100;
        const newRefundableBalance = Math.round((prevRefundable + resolvedAmount) * 100) / 100;

        await payRef.set({
            paymentId: safePaymentId,
            uid: safeUid,
            amount: resolvedAmount,
            newDepositBalance,
            newDepositedTotal,
            refundableDepositBalance: newRefundableBalance,
            status: 'approved',
            credited: true,
            approvedAt: now
        }, { merge: true });

        await userRef.set({
            tigrinhoDepositBalance: newDepositBalance,
            tigrinhoDepositedTotal: newDepositedTotal,
            refundableDepositBalance: newRefundableBalance,
            tigrinhoDepositLocked: false,
            lastChestDepositPaymentId: safePaymentId,
            lastChestDepositAt: now
        }, { merge: true });

        await db.collection('notifications').add({
            toUid: safeUid,
            type: 'chest_deposit',
            title: `Depósito Pix de R$ ${resolvedAmount.toFixed(2).replace('.', ',')} Confirmado! 💰`,
            message: `Seu depósito foi creditado no saldo do Baú/Tigrinho VIP! Saldo depositado: R$ ${newDepositBalance.toFixed(2).replace('.', ',')}. Você pode reembolsar antes de usar em qualquer jogo.`,
            read: false,
            createdAt: now,
            author: 'VORTEX VIP'
        }).catch(() => {});

        return {
            alreadyCredited: false,
            serverCredited: true,
            amount: resolvedAmount,
            newDepositBalance,
            newDepositedTotal,
            refundableDepositBalance: newRefundableBalance
        };
    } catch (e) {
        console.error('[CHEST DEPOSIT PIX] Erro ao creditar depósito no Firestore:', e);
        return { alreadyCredited: false, serverCredited: false, error: e.message };
    }
}

/**
 * Ativa Plano PRO (R$ 19,90/mês) ou VIP (R$ 49,90/mês) após pagamento Pix aprovado (idempotente)
 */
async function activateLivePlanInFirestore(uid, paymentId, tier, amount) {
    if (!uid || !paymentId) return { alreadyCredited: false, skipped: true };
    const safeUid = String(uid);
    const safePaymentId = String(paymentId);
    const normalizedTier = String(tier || '').toUpperCase() === 'VIP' ? 'VIP' : 'PRO';
    const plan = LIVE_SUBSCRIPTION_PLANS[normalizedTier];
    const resolvedAmount = Number(plan ? plan.amount : amount || 0);
    const now = Date.now();
    const planExpiresAt = now + (30 * 24 * 60 * 60 * 1000);

    if (!db) {
        return {
            alreadyCredited: false,
            serverCredited: false,
            tier: normalizedTier,
            amount: resolvedAmount,
            planExpiresAt,
            ...(normalizedTier === 'PRO' ? { newCoinsBalance: Number(plan.monthlyCoins || 500) } : {})
        };
    }

    try {
        const payRef = db.collection('live_plan_payments').doc(safePaymentId);
        const existingSnap = await payRef.get();
        if (existingSnap.exists && existingSnap.data()?.credited === true) {
            const existing = existingSnap.data() || {};
            return {
                alreadyCredited: true,
                serverCredited: true,
                tier: existing.tier || normalizedTier,
                amount: Number(existing.amount || resolvedAmount),
                planExpiresAt: Number(existing.planExpiresAt || planExpiresAt),
                ...(existing.newCoinsBalance !== undefined && existing.newCoinsBalance !== null
                    ? { newCoinsBalance: Number(existing.newCoinsBalance) }
                    : {})
            };
        }

        const userRef = db.collection('users').doc(safeUid);
        const userSnap = await userRef.get();
        const userData = userSnap.exists ? (userSnap.data() || {}) : {};
        const userPatch = {
            livePlan: normalizedTier,
            livePlanActive: true,
            livePlanExpiresAt: planExpiresAt,
            lastLivePlanPaymentId: safePaymentId,
            lastLivePlanActivatedAt: now
        };

        let newCoinsBalance = null;
        if (normalizedTier === 'PRO') {
            const prevCoins = Math.max(0, Number(userData.liveCoinsBalance || 0));
            const liveExtraBytes = Number(plan.extraLiveStorageBytes || LIVE_PRO_STORAGE_EXTRA_BYTES);
            newCoinsBalance = prevCoins + Number(plan.monthlyCoins || 500);
            userPatch.liveCoinsBalance = newCoinsBalance;
            userPatch.liveReachBoost = true;
            userPatch.liveStorageBonusBytes = liveExtraBytes;
            userPatch.liveStorageLimitBytes = liveExtraBytes;
            userPatch.liveStorageExpiresAt = planExpiresAt;
        } else {
            userPatch.isVip = true;
            userPatch.isVerified = true;
            userPatch.vipStatus = 'active';
            userPatch.vipExpiresAt = planExpiresAt;
            userPatch.vortexVipSupport = true;
            userPatch.exclusiveContentAccess = true;
        }

        await payRef.set({
            paymentId: safePaymentId,
            uid: safeUid,
            tier: normalizedTier,
            amount: resolvedAmount,
            planExpiresAt,
            ...(newCoinsBalance !== null ? { newCoinsBalance } : {}),
            status: 'approved',
            credited: true,
            approvedAt: now
        }, { merge: true });

        await userRef.set(userPatch, { merge: true });

        await db.collection('notifications').add({
            toUid: safeUid,
            type: 'live_plan',
            title: normalizedTier === 'VIP' ? 'Plano VIP Ativado! 👑' : 'Plano PRO Ativado! 🚀',
            message: normalizedTier === 'VIP'
                ? `Seu pagamento Pix de R$ ${resolvedAmount.toFixed(2).replace('.', ',')} foi aprovado! Selo Verificado Dourado, Suporte Vortex VIP e Conteúdo Exclusivo liberados por 30 dias.`
                : `Seu pagamento Pix de R$ ${resolvedAmount.toFixed(2).replace('.', ',')} foi aprovado! +10 GB de armazenamento exclusivo para Live (até expirar), Alcançar mais pessoas no Feed Reels e 500 Moedas/mês liberados por 30 dias.`,
            read: false,
            createdAt: now,
            author: 'VORTEX VIP'
        }).catch(() => {});

        return {
            alreadyCredited: false,
            serverCredited: true,
            tier: normalizedTier,
            amount: resolvedAmount,
            planExpiresAt,
            ...(newCoinsBalance !== null ? { newCoinsBalance } : {})
        };
    } catch (e) {
        console.error('[LIVE PLAN PIX] Erro ao ativar plano no Firestore:', e);
        return { alreadyCredited: false, serverCredited: false, error: e.message };
    }
}

// 1. Configuração pública para o cliente (somente Public Key)
app.get('/api/config', (req, res) => {
    res.json({
        publicKey: getMercadoPagoPublicKey(),
        amount: 30.00,
        currency: 'BRL',
        plan: 'Assinatura Mensal Selo VIP - VORTEX VIP'
    });
});

// 2. Criação de Pagamento PIX (R$ 30,00)
app.post('/api/create-pix-payment', async (req, res) => {
    try {
        const mpAccessToken = requireMercadoPagoAccessToken(res);
        if (!mpAccessToken) return;

        const { uid, email, name, cpf } = req.body || {};
        if (!uid) {
            return res.status(400).json({ error: 'UID do usuário é obrigatório.' });
        }

        const payerEmail = (email && email.includes('@')) ? email.trim() : 'cliente@vortex.vip';
        const cleanCpf = (cpf || '11144477735').replace(/\D/g, '').padEnd(11, '0').slice(0, 11);
        const nameParts = (name || 'Cliente VORTEX').trim().split(/\s+/);
        const firstName = nameParts[0] || 'Cliente';
        const lastName = nameParts.slice(1).join(' ') || 'VIP';

        const host = req.get('host') || '';
        const isPublicDomain = host && !host.includes('localhost') && !host.includes('127.0.0.1');

        const paymentPayload = {
            transaction_amount: 30.00,
            description: 'Assinatura Mensal Selo VIP - VORTEX',
            payment_method_id: 'pix',
            payer: {
                email: payerEmail,
                first_name: firstName,
                last_name: lastName,
                identification: {
                    type: 'CPF',
                    number: cleanCpf
                }
            },
            ...(isPublicDomain ? { notification_url: `${req.protocol}://${host}/api/mercadopago-webhook` } : {}),
            metadata: {
                uid: uid,
                plan: 'vip_monthly',
                amount: 30.00
            }
        };

        const mpRes = await fetch('https://api.mercadopago.com/v1/payments', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${mpAccessToken}`,
                'Content-Type': 'application/json',
                'X-Idempotency-Key': `${uid}_pix_${Date.now()}`
            },
            body: JSON.stringify(paymentPayload)
        });

        const mpData = await mpRes.json();

        if (!mpRes.ok) {
            console.error('Erro Mercado Pago PIX:', mpData);
            return res.status(mpRes.status).json({
                error: mpData.message || 'Erro ao gerar Pix no Mercado Pago.',
                details: mpData
            });
        }

        const pointOfInteraction = mpData.point_of_interaction || {};
        const transactionData = pointOfInteraction.transaction_data || {};

        if (db && mpData.id) {
            db.collection('vip_payments').doc(String(mpData.id)).set({
                uid,
                paymentId: String(mpData.id),
                type: 'pix',
                amount: 30.00,
                status: mpData.status || 'pending',
                createdAt: Date.now()
            }, { merge: true }).catch(() => {});
        }

        res.json({
            id: mpData.id,
            status: mpData.status,
            qr_code: transactionData.qr_code || '',
            qr_code_base64: transactionData.qr_code_base64 || '',
            ticket_url: transactionData.ticket_url || '',
            amount: 30.00
        });
    } catch (err) {
        console.error('Erro ao processar criação de Pix:', err);
        res.status(500).json({ error: 'Erro interno ao gerar pagamento Pix.' });
    }
});

// 3. Criação de Pagamento via Cartão de Crédito ou Débito (R$ 30,00)
app.post('/api/create-card-payment', async (req, res) => {
    try {
        const mpAccessToken = requireMercadoPagoAccessToken(res);
        if (!mpAccessToken) return;

        const {
            token,
            paymentMethodId,
            issuerId,
            installments = 1,
            payer,
            uid,
            isDebit = false
        } = req.body || {};

        if (!uid || !token) {
            return res.status(400).json({ error: 'Token do cartão e UID são obrigatórios.' });
        }

        const host = req.get('host') || '';
        const isPublicDomain = host && !host.includes('localhost') && !host.includes('127.0.0.1');

        const paymentPayload = {
            transaction_amount: 30.00,
            token: token,
            description: isDebit ? 'Assinatura Selo VIP (Débito) - VORTEX' : 'Assinatura Mensal Selo VIP (Crédito) - VORTEX',
            installments: Number(installments) || 1,
            payment_method_id: paymentMethodId || (isDebit ? 'debelo' : 'master'),
            ...(issuerId ? { issuer_id: String(issuerId) } : {}),
            ...(isPublicDomain ? { notification_url: `${req.protocol}://${host}/api/mercadopago-webhook` } : {}),
            payer: {
                email: payer?.email || 'cliente@vortex.vip',
                identification: {
                    type: payer?.identification?.type || 'CPF',
                    number: (payer?.identification?.number || '11144477735').replace(/\D/g, '')
                }
            },
            metadata: {
                uid: uid,
                plan: 'vip_monthly',
                isDebit: Boolean(isDebit)
            }
        };

        const mpRes = await fetch('https://api.mercadopago.com/v1/payments', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${mpAccessToken}`,
                'Content-Type': 'application/json',
                'X-Idempotency-Key': `${uid}_card_${Date.now()}`
            },
            body: JSON.stringify(paymentPayload)
        });

        const mpData = await mpRes.json();

        if (!mpRes.ok) {
            console.error('Erro Mercado Pago Cartão:', mpData);
            return res.status(mpRes.status).json({
                error: mpData.message || 'Erro ao processar cartão.',
                details: mpData
            });
        }

        const paymentType = isDebit ? 'card_debit' : 'card_credit';
        if (mpData.status === 'approved') {
            await activateUserVipInFirestore(uid, mpData.id, paymentType);
        } else if (db && mpData.id) {
            db.collection('vip_payments').doc(String(mpData.id)).set({
                uid,
                paymentId: String(mpData.id),
                type: paymentType,
                amount: 30.00,
                status: mpData.status || 'pending',
                credited: false,
                createdAt: Date.now()
            }, { merge: true }).catch(() => {});
        }

        res.json({
            id: mpData.id,
            status: mpData.status,
            status_detail: mpData.status_detail,
            isApproved: mpData.status === 'approved',
            amount: 30.00
        });
    } catch (err) {
        console.error('Erro ao processar pagamento com cartão:', err);
        res.status(500).json({ error: 'Erro interno ao processar pagamento com cartão.' });
    }
});

// 4. Checagem de Status do Pagamento (Polling para Pix e Cartão)
app.get('/api/payment-status/:id', async (req, res) => {
    const paymentId = req.params.id;
    if (!paymentId) return res.status(400).json({ error: 'ID do pagamento não informado.' });

    const mpAccessToken = requireMercadoPagoAccessToken(res);
    if (!mpAccessToken) return;

    try {
        const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
            headers: {
                'Authorization': `Bearer ${mpAccessToken}`
            }
        });

        const mpData = await mpRes.json();
        if (!mpRes.ok) {
            return res.status(mpRes.status).json(mpData);
        }

        const isApproved = mpData.status === 'approved';
        const uid = mpData.metadata?.uid;

        let actRes = null;
        if (isApproved && uid) {
            actRes = await activateUserVipInFirestore(uid, paymentId, mpData.payment_method_id || 'pix');
        }

        res.json({
            id: mpData.id,
            status: mpData.status,
            status_detail: mpData.status_detail,
            isApproved: isApproved,
            uid: uid || null,
            alreadyCredited: Boolean(actRes?.alreadyCredited),
            serverCredited: Boolean(actRes?.serverCredited)
        });
    } catch (err) {
        console.error('Erro ao verificar status do pagamento:', err);
        res.status(500).json({ error: 'Erro ao consultar pagamento.' });
    }
});

// 5. Webhook do Mercado Pago (Notificação Instantânea IPN)
app.post('/api/mercadopago-webhook', async (req, res) => {
    res.status(200).send('OK');

    try {
        const mpAccessToken = getMercadoPagoAccessToken();
        if (!mpAccessToken) {
            console.warn('[MP WEBHOOK] MERCADO_PAGO_ACCESS_TOKEN ausente; webhook ignorado.');
            return;
        }

        const query = req.query || {};
        const body = req.body || {};
        const paymentId = query['data.id'] || body?.data?.id || query.id || body.id;
        const topic = query.type || body.type || query.topic || body.action;

        if ((topic === 'payment' || String(topic).includes('payment')) && paymentId) {
            const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
                headers: {
                    'Authorization': `Bearer ${mpAccessToken}`
                }
            });

            if (mpRes.ok) {
                const mpData = await mpRes.json();
                if (mpData.status === 'approved') {
                    if (mpData.metadata?.type === 'channel_membership') {
                        const channelOwnerUid = mpData.metadata?.channel_owner_uid;
                        const subscriberUid = mpData.metadata?.subscriber_uid;
                        const tier = mpData.metadata?.tier === 'superfan' ? 'superfan' : 'member';
                        const amount = Number(mpData.transaction_amount || mpData.metadata?.amount || 0);
                        const feePercent = mpData.metadata?.fee_percent !== undefined ? Number(mpData.metadata.fee_percent) : undefined;
                        if (channelOwnerUid && subscriberUid) {
                            await activateChannelMembershipInFirestore(channelOwnerUid, subscriberUid, paymentId, amount, {
                                tier,
                                subscriberName: mpData.metadata?.subscriber_name || '',
                                channelName: mpData.metadata?.channel_name || '',
                                feePercent
                            });
                        }
                    } else if (mpData.metadata?.type === 'storage_upgrade') {
                        const uid = mpData.metadata?.uid;
                        const amount = Number(mpData.transaction_amount || mpData.metadata?.amount || STORAGE_UPGRADE_PRICE_BRL);
                        if (uid) {
                            await activateUserStorageUpgradeInFirestore(uid, paymentId, amount);
                        }
                    } else if (mpData.metadata?.type === 'live_coins') {
                        const uid = mpData.metadata?.uid;
                        const coins = Number(mpData.metadata?.coins || 0);
                        const amount = Number(mpData.transaction_amount || mpData.metadata?.amount || 0);
                        if (uid && coins > 0) {
                            await activateLiveCoinsPurchaseInFirestore(uid, paymentId, coins, amount);
                        }
                    } else if (mpData.metadata?.type === 'live_plan') {
                        const uid = mpData.metadata?.uid;
                        const tier = String(mpData.metadata?.tier || 'PRO').toUpperCase();
                        const amount = Number(mpData.transaction_amount || mpData.metadata?.amount || 0);
                        if (uid && (tier === 'PRO' || tier === 'VIP')) {
                            await activateLivePlanInFirestore(uid, paymentId, tier, amount);
                        }
                    } else if (mpData.metadata?.type === 'scratchcard_pack') {
                        const uid = mpData.metadata?.uid;
                        const qty = Number(mpData.metadata?.qty || SCRATCHCARD_PACK_QTY);
                        const amount = Number(mpData.transaction_amount || mpData.metadata?.amount || SCRATCHCARD_PACK_PRICE_BRL);
                        if (uid && qty > 0) {
                            await activateScratchcardPackInFirestore(uid, paymentId, qty, amount);
                        }
                    } else if (mpData.metadata?.type === 'chest_deposit') {
                        const uid = mpData.metadata?.uid;
                        const amount = Number(mpData.transaction_amount || mpData.metadata?.amount || 0);
                        if (uid && amount > 0) {
                            await activateChestDepositInFirestore(uid, paymentId, amount);
                        }
                    } else {
                        const uid = mpData.metadata?.uid;
                        if (uid) {
                            await activateUserVipInFirestore(uid, paymentId, mpData.payment_method_id || 'pix');
                        }
                    }
                }
            }
        }
    } catch (err) {
        console.error('Erro ao processar webhook do Mercado Pago:', err);
    }
});

// 5b. Criação de Pagamento Pix para Assinatura Seja Membro ou Super Fã do Canal (R$ 1,00 a R$ 5.000,00)
app.post('/api/create-channel-membership-pix', async (req, res) => {
    try {
        const mpAccessToken = requireMercadoPagoAccessToken(res);
        if (!mpAccessToken) return;

        const {
            channelOwnerUid,
            subscriberUid,
            name,
            cpf,
            email,
            amount,
            channelName,
            tier: rawTier
        } = req.body || {};

        const tier = rawTier === 'superfan' ? 'superfan' : 'member';
        const isSuperFanTier = tier === 'superfan';

        if (!channelOwnerUid || !subscriberUid) {
            return res.status(400).json({ error: 'channelOwnerUid e subscriberUid são obrigatórios.' });
        }
        if (channelOwnerUid === subscriberUid) {
            return res.status(400).json({ error: `Você não pode assinar o ${isSuperFanTier ? 'Super Fã' : 'Seja Membro'} do seu próprio canal.` });
        }

        let resolvedAmount = Number(amount || 0);
        let resolvedChannelName = String(channelName || 'Canal VORTEX').trim().slice(0, 60);

        if (db) {
            try {
                const ownerSnap = await db.collection('users').doc(String(channelOwnerUid)).get();
                if (ownerSnap.exists) {
                    const ownerData = ownerSnap.data() || {};
                    const isTierEnabled = isSuperFanTier ? ownerData.channelSuperFanPaidEnabled : ownerData.channelMemberPaidEnabled;
                    if (!isTierEnabled) {
                        return res.status(400).json({ error: `Este canal não está com assinatura paga de ${isSuperFanTier ? 'Super Fã' : 'Seja Membro'} ativada no momento.` });
                    }
                    const tierStoredPrice = isSuperFanTier ? ownerData.channelSuperFanPrice : ownerData.channelMemberPrice;
                    resolvedAmount = Number(tierStoredPrice || resolvedAmount || 0);
                    if (ownerData.channelName || ownerData.name) {
                        resolvedChannelName = String(ownerData.channelName || ownerData.name).trim().slice(0, 60);
                    }
                }
            } catch (dbErr) {
                console.warn('[CHANNEL MEMBER PIX] Aviso ao ler dados do criador:', dbErr.message);
            }
        }

        const finalAmount = Math.round(resolvedAmount * 100) / 100;
        if (!Number.isFinite(finalAmount) || finalAmount < 1 || finalAmount > 5000) {
            return res.status(400).json({ error: 'Valor da assinatura inválido (R$ 1,00 a R$ 5.000,00).' });
        }

        const feePercent = await getChannelMemberFeePercentFromFirestore();
        const { grossAmount, platformFee, creatorNet } = calculateChannelMembershipSplit(finalAmount, feePercent);

        const payerEmail = (email && String(email).includes('@')) ? String(email).trim() : 'cliente@vortex.vip';
        const cleanCpf = String(cpf || '11144477735').replace(/\D/g, '').padEnd(11, '0').slice(0, 11);
        const nameParts = String(name || 'Assinante VORTEX').trim().split(/\s+/);
        const firstName = nameParts[0] || 'Assinante';
        const lastName = nameParts.slice(1).join(' ') || 'VIP';

        const host = req.get('host') || '';
        const isPublicDomain = host && !host.includes('localhost') && !host.includes('127.0.0.1');

        const paymentPayload = {
            transaction_amount: grossAmount,
            description: `${isSuperFanTier ? 'Super Fã' : 'Seja Membro'} - ${resolvedChannelName} (VORTEX)`.slice(0, 120),
            payment_method_id: 'pix',
            payer: {
                email: payerEmail,
                first_name: firstName,
                last_name: lastName,
                identification: {
                    type: 'CPF',
                    number: cleanCpf
                }
            },
            ...(isPublicDomain ? { notification_url: `${req.protocol}://${host}/api/mercadopago-webhook` } : {}),
            metadata: {
                type: 'channel_membership',
                tier,
                channel_owner_uid: String(channelOwnerUid),
                subscriber_uid: String(subscriberUid),
                subscriber_name: String(name || 'Assinante VORTEX').trim().slice(0, 80),
                channel_name: resolvedChannelName,
                amount: grossAmount,
                fee_percent: feePercent,
                platform_fee: platformFee,
                creator_net: creatorNet
            }
        };

        const mpRes = await fetch('https://api.mercadopago.com/v1/payments', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${mpAccessToken}`,
                'Content-Type': 'application/json',
                'X-Idempotency-Key': `${isSuperFanTier ? 'csfan' : 'cmem'}_${channelOwnerUid}_${subscriberUid}_${Date.now()}`
            },
            body: JSON.stringify(paymentPayload)
        });

        const mpData = await mpRes.json();
        if (!mpRes.ok) {
            console.error('Erro Mercado Pago Seja Membro/Super Fã PIX:', mpData);
            return res.status(mpRes.status).json({
                error: mpData.message || 'Erro ao gerar Pix no Mercado Pago.',
                details: mpData
            });
        }

        const transactionData = mpData.point_of_interaction?.transaction_data || {};

        if (db && mpData.id) {
            db.collection('channel_member_payments').doc(String(mpData.id)).set({
                paymentId: String(mpData.id),
                tier,
                channelOwnerUid: String(channelOwnerUid),
                subscriberUid: String(subscriberUid),
                subscriberName: String(name || '').trim().slice(0, 80),
                channelName: resolvedChannelName,
                amount: grossAmount,
                grossAmount,
                feePercent,
                platformFee,
                creatorNet,
                status: mpData.status || 'pending',
                credited: false,
                createdAt: Date.now()
            }, { merge: true }).catch(() => {});
        }

        res.json({
            id: mpData.id,
            tier,
            status: mpData.status,
            qr_code: transactionData.qr_code || '',
            qr_code_base64: transactionData.qr_code_base64 || '',
            ticket_url: transactionData.ticket_url || '',
            amount: grossAmount,
            feePercent,
            platformFee,
            creatorNet,
            channelOwnerUid: String(channelOwnerUid),
            subscriberUid: String(subscriberUid)
        });
    } catch (err) {
        console.error('Erro ao gerar Pix de Seja Membro:', err);
        res.status(500).json({ error: 'Erro interno ao gerar pagamento Pix de Seja Membro.' });
    }
});

// 5c. Consulta de Status do Pix Seja Membro (Polling + Liberação Idempotente)
app.get('/api/channel-membership-payment-status/:id', async (req, res) => {
    const paymentId = req.params.id;
    if (!paymentId) return res.status(400).json({ error: 'ID do pagamento não informado.' });

    const mpAccessToken = requireMercadoPagoAccessToken(res);
    if (!mpAccessToken) return;

    try {
        const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
            headers: {
                'Authorization': `Bearer ${mpAccessToken}`
            }
        });
        const mpData = await mpRes.json();
        if (!mpRes.ok) {
            return res.status(mpRes.status).json(mpData);
        }

        let channelOwnerUid = mpData.metadata?.channel_owner_uid || '';
        let subscriberUid = mpData.metadata?.subscriber_uid || '';
        let tier = mpData.metadata?.tier === 'superfan' ? 'superfan' : (mpData.metadata?.tier || '');
        let amount = Number(mpData.transaction_amount || mpData.metadata?.amount || 0);
        let subscriberName = mpData.metadata?.subscriber_name || '';
        let channelName = mpData.metadata?.channel_name || '';
        let feePercent = mpData.metadata?.fee_percent !== undefined ? Number(mpData.metadata.fee_percent) : undefined;

        if ((!channelOwnerUid || !subscriberUid || !tier || feePercent === undefined) && db) {
            try {
                const paySnap = await db.collection('channel_member_payments').doc(String(paymentId)).get();
                if (paySnap.exists) {
                    const p = paySnap.data() || {};
                    channelOwnerUid = channelOwnerUid || p.channelOwnerUid || '';
                    subscriberUid = subscriberUid || p.subscriberUid || '';
                    tier = tier || p.tier || '';
                    amount = amount || Number(p.amount || 0);
                    subscriberName = subscriberName || p.subscriberName || '';
                    channelName = channelName || p.channelName || '';
                    if (feePercent === undefined && p.feePercent !== undefined) {
                        feePercent = Number(p.feePercent);
                    }
                }
            } catch (_) {}
        }
        tier = tier === 'superfan' ? 'superfan' : 'member';

        const isApproved = mpData.status === 'approved';
        let splitInfo = calculateChannelMembershipSplit(amount, feePercent);
        let fanRank = 0;
        if (isApproved && channelOwnerUid && subscriberUid) {
            const actRes = await activateChannelMembershipInFirestore(channelOwnerUid, subscriberUid, paymentId, amount, {
                tier,
                subscriberName,
                channelName,
                feePercent
            });
            if (actRes) {
                if (actRes.fanRank) fanRank = actRes.fanRank;
                if (actRes.feePercent !== undefined) {
                    splitInfo = {
                        grossAmount: actRes.grossAmount ?? splitInfo.grossAmount,
                        feePercent: actRes.feePercent,
                        platformFee: actRes.platformFee ?? splitInfo.platformFee,
                        creatorNet: actRes.creatorNet ?? splitInfo.creatorNet
                    };
                }
            }
        }

        res.json({
            id: mpData.id,
            tier,
            fanRank,
            status: mpData.status,
            status_detail: mpData.status_detail,
            isApproved,
            channelOwnerUid: channelOwnerUid || null,
            subscriberUid: subscriberUid || null,
            amount: splitInfo.grossAmount,
            feePercent: splitInfo.feePercent,
            platformFee: splitInfo.platformFee,
            creatorNet: splitInfo.creatorNet
        });
    } catch (err) {
        console.error('Erro ao consultar pagamento Seja Membro:', err);
        res.status(500).json({ error: 'Erro ao consultar pagamento Pix Seja Membro.' });
    }
});

// 5d. Criação de Pagamento Pix para Expansão de Armazenamento (+15 GB por R$ 20,00)
app.post('/api/create-storage-pix-payment', async (req, res) => {
    try {
        const mpAccessToken = requireMercadoPagoAccessToken(res);
        if (!mpAccessToken) return;

        const { uid, name, cpf, email } = req.body || {};
        if (!uid) {
            return res.status(400).json({ error: 'UID do usuário é obrigatório.' });
        }

        const cleanCpf = String(cpf || '').replace(/\D/g, '');
        if (cleanCpf.length !== 11) {
            return res.status(400).json({ error: 'CPF inválido. Informe os 11 dígitos.' });
        }

        const payerEmail = (email && String(email).includes('@')) ? String(email).trim() : 'cliente@vortex.vip';
        const nameParts = String(name || 'Usuário VORTEX').trim().split(/\s+/);
        const firstName = nameParts[0] || 'Usuário';
        const lastName = nameParts.slice(1).join(' ') || 'VIP';

        const host = req.get('host') || '';
        const isPublicDomain = host && !host.includes('localhost') && !host.includes('127.0.0.1');

        const paymentPayload = {
            transaction_amount: STORAGE_UPGRADE_PRICE_BRL,
            description: 'Expansão de Armazenamento +15 GB - VORTEX VIP',
            payment_method_id: 'pix',
            payer: {
                email: payerEmail,
                first_name: firstName,
                last_name: lastName,
                identification: {
                    type: 'CPF',
                    number: cleanCpf
                }
            },
            ...(isPublicDomain ? { notification_url: `${req.protocol}://${host}/api/mercadopago-webhook` } : {}),
            metadata: {
                type: 'storage_upgrade',
                uid: String(uid),
                extra_bytes: STORAGE_UPGRADE_EXTRA_BYTES,
                amount: STORAGE_UPGRADE_PRICE_BRL
            }
        };

        const mpRes = await fetch('https://api.mercadopago.com/v1/payments', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${mpAccessToken}`,
                'Content-Type': 'application/json',
                'X-Idempotency-Key': `${uid}_storage_${Date.now()}`
            },
            body: JSON.stringify(paymentPayload)
        });

        const mpData = await mpRes.json();
        if (!mpRes.ok) {
            console.error('Erro Mercado Pago Pix Armazenamento:', mpData);
            return res.status(mpRes.status).json({
                error: mpData.message || 'Erro ao gerar Pix de expansão de armazenamento.',
                details: mpData
            });
        }

        const pointOfInteraction = mpData.point_of_interaction || {};
        const transactionData = pointOfInteraction.transaction_data || {};

        if (db && mpData.id) {
            db.collection('storage_upgrade_payments').doc(String(mpData.id)).set({
                paymentId: String(mpData.id),
                uid: String(uid),
                amount: STORAGE_UPGRADE_PRICE_BRL,
                addedBytes: STORAGE_UPGRADE_EXTRA_BYTES,
                status: mpData.status || 'pending',
                credited: false,
                createdAt: Date.now()
            }, { merge: true }).catch(() => {});
        }

        res.json({
            id: mpData.id,
            status: mpData.status,
            amount: STORAGE_UPGRADE_PRICE_BRL,
            extraBytes: STORAGE_UPGRADE_EXTRA_BYTES,
            qr_code: transactionData.qr_code || '',
            qr_code_base64: transactionData.qr_code_base64 || '',
            ticket_url: transactionData.ticket_url || ''
        });
    } catch (err) {
        console.error('Erro ao gerar Pix de Armazenamento:', err);
        res.status(500).json({ error: 'Erro interno ao gerar pagamento Pix de armazenamento.' });
    }
});

// 5e. Consulta de Status do Pix de Expansão de Armazenamento (+15 GB por R$ 20,00)
app.get('/api/storage-payment-status/:id', async (req, res) => {
    const paymentId = req.params.id;
    if (!paymentId) return res.status(400).json({ error: 'ID do pagamento não informado.' });

    const mpAccessToken = requireMercadoPagoAccessToken(res);
    if (!mpAccessToken) return;

    try {
        const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
            headers: {
                'Authorization': `Bearer ${mpAccessToken}`
            }
        });
        const mpData = await mpRes.json();
        if (!mpRes.ok) {
            return res.status(mpRes.status).json(mpData);
        }

        let uid = mpData.metadata?.uid || '';
        const amount = Number(mpData.transaction_amount || mpData.metadata?.amount || STORAGE_UPGRADE_PRICE_BRL);

        if (!uid && db) {
            try {
                const paySnap = await db.collection('storage_upgrade_payments').doc(String(paymentId)).get();
                if (paySnap.exists) {
                    uid = paySnap.data()?.uid || '';
                }
            } catch (_) {}
        }

        const isApproved = mpData.status === 'approved';
        let actRes = null;
        if (isApproved && uid) {
            actRes = await activateUserStorageUpgradeInFirestore(uid, paymentId, amount);
        }

        res.json({
            id: mpData.id,
            status: mpData.status,
            status_detail: mpData.status_detail,
            isApproved,
            uid: uid || null,
            addedBytes: actRes?.addedBytes || STORAGE_UPGRADE_EXTRA_BYTES,
            newBonusBytes: actRes?.newBonusBytes ?? null,
            newLimitBytes: actRes?.newLimitBytes || null,
            upgradeCount: actRes?.upgradeCount ?? null,
            alreadyCredited: Boolean(actRes?.alreadyCredited),
            serverCredited: Boolean(actRes?.serverCredited)
        });
    } catch (err) {
        console.error('Erro ao verificar status do pagamento de armazenamento:', err);
        res.status(500).json({ error: 'Erro ao consultar pagamento de armazenamento.' });
    }
});

// 5f. Criação de Pagamento Pix Real para Moedas de Ouro da Loja (100 R$ 4,99 | 500 R$ 19,99 | 1.500 R$ 49,99)
app.post('/api/create-live-coins-pix', async (req, res) => {
    try {
        const mpAccessToken = requireMercadoPagoAccessToken(res);
        if (!mpAccessToken) return;

        const { uid, coins, name, cpf, email } = req.body || {};
        if (!uid) {
            return res.status(400).json({ error: 'UID do usuário é obrigatório.' });
        }

        const pack = LIVE_COIN_PACKS[Number(coins)];
        if (!pack) {
            return res.status(400).json({ error: 'Pacote de Moedas de Ouro inválido.' });
        }

        const cleanCpf = String(cpf || '').replace(/\D/g, '');
        if (cleanCpf.length !== 11) {
            return res.status(400).json({ error: 'CPF inválido. Informe os 11 dígitos.' });
        }

        const payerEmail = (email && String(email).includes('@')) ? String(email).trim() : 'cliente@vortex.vip';
        const nameParts = String(name || 'Usuário VORTEX').trim().split(/\s+/);
        const firstName = nameParts[0] || 'Usuário';
        const lastName = nameParts.slice(1).join(' ') || 'VIP';

        const host = req.get('host') || '';
        const isPublicDomain = host && !host.includes('localhost') && !host.includes('127.0.0.1');

        const paymentPayload = {
            transaction_amount: pack.amount,
            description: `${pack.label} - Loja VORTEX VIP`,
            payment_method_id: 'pix',
            payer: {
                email: payerEmail,
                first_name: firstName,
                last_name: lastName,
                identification: {
                    type: 'CPF',
                    number: cleanCpf
                }
            },
            ...(isPublicDomain ? { notification_url: `${req.protocol}://${host}/api/mercadopago-webhook` } : {}),
            metadata: {
                type: 'live_coins',
                uid: String(uid),
                coins: pack.coins,
                amount: pack.amount
            }
        };

        const mpRes = await fetch('https://api.mercadopago.com/v1/payments', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${mpAccessToken}`,
                'Content-Type': 'application/json',
                'X-Idempotency-Key': `${uid}_coins_${pack.coins}_${Date.now()}`
            },
            body: JSON.stringify(paymentPayload)
        });

        const mpData = await mpRes.json();
        if (!mpRes.ok) {
            console.error('Erro Mercado Pago Pix Moedas:', mpData);
            return res.status(mpRes.status).json({
                error: mpData.message || 'Erro ao gerar Pix das Moedas de Ouro.',
                details: mpData
            });
        }

        const pointOfInteraction = mpData.point_of_interaction || {};
        const transactionData = pointOfInteraction.transaction_data || {};

        if (db && mpData.id) {
            db.collection('live_coins_payments').doc(String(mpData.id)).set({
                paymentId: String(mpData.id),
                uid: String(uid),
                coins: pack.coins,
                amount: pack.amount,
                status: mpData.status || 'pending',
                credited: false,
                createdAt: Date.now()
            }, { merge: true }).catch(() => {});
        }

        res.json({
            id: mpData.id,
            status: mpData.status,
            coins: pack.coins,
            amount: pack.amount,
            label: pack.label,
            qr_code: transactionData.qr_code || '',
            qr_code_base64: transactionData.qr_code_base64 || '',
            ticket_url: transactionData.ticket_url || ''
        });
    } catch (err) {
        console.error('Erro ao gerar Pix de Moedas:', err);
        res.status(500).json({ error: 'Erro interno ao gerar pagamento Pix das Moedas de Ouro.' });
    }
});

// 5g. Consulta de Status do Pix das Moedas de Ouro
app.get('/api/live-coins-payment-status/:id', async (req, res) => {
    const paymentId = req.params.id;
    if (!paymentId) return res.status(400).json({ error: 'ID do pagamento não informado.' });

    const mpAccessToken = requireMercadoPagoAccessToken(res);
    if (!mpAccessToken) return;

    try {
        const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
            headers: {
                'Authorization': `Bearer ${mpAccessToken}`
            }
        });
        const mpData = await mpRes.json();
        if (!mpRes.ok) {
            return res.status(mpRes.status).json(mpData);
        }

        let uid = mpData.metadata?.uid || '';
        let coins = Number(mpData.metadata?.coins || 0);
        let amount = Number(mpData.transaction_amount || mpData.metadata?.amount || 0);

        if ((!uid || !coins) && db) {
            try {
                const paySnap = await db.collection('live_coins_payments').doc(String(paymentId)).get();
                if (paySnap.exists) {
                    const pData = paySnap.data() || {};
                    uid = uid || pData.uid || '';
                    coins = coins || Number(pData.coins || 0);
                    amount = amount || Number(pData.amount || 0);
                }
            } catch (_) {}
        }

        const isApproved = mpData.status === 'approved';
        let actRes = null;
        if (isApproved && uid && coins > 0) {
            actRes = await activateLiveCoinsPurchaseInFirestore(uid, paymentId, coins, amount);
        }

        res.json({
            id: mpData.id,
            status: mpData.status,
            status_detail: mpData.status_detail,
            isApproved,
            uid: uid || null,
            coins: actRes?.coins || coins,
            amount: actRes?.amount || amount,
            newBalance: actRes?.newBalance ?? null,
            alreadyCredited: Boolean(actRes?.alreadyCredited),
            serverCredited: Boolean(actRes?.serverCredited)
        });
    } catch (err) {
        console.error('Erro ao verificar status do pagamento de moedas:', err);
        res.status(500).json({ error: 'Erro ao consultar pagamento das Moedas de Ouro.' });
    }
});

// 5g-2. Criação de Pagamento Pix Real para Pacote de 10 Raspadinhas VORTEX VIP Milionária (R$ 5,00)
app.post('/api/create-scratchcard-pix', async (req, res) => {
    try {
        const mpAccessToken = requireMercadoPagoAccessToken(res);
        if (!mpAccessToken) return;

        const { uid, name, cpf, email } = req.body || {};
        if (!uid) {
            return res.status(400).json({ error: 'UID do usuário é obrigatório.' });
        }

        const cleanCpf = String(cpf || '').replace(/\D/g, '');
        if (cleanCpf.length !== 11) {
            return res.status(400).json({ error: 'CPF inválido. Informe os 11 dígitos.' });
        }

        const payerEmail = (email && String(email).includes('@')) ? String(email).trim() : 'cliente@vortex.vip';
        const nameParts = String(name || 'Usuário VORTEX').trim().split(/\s+/);
        const firstName = nameParts[0] || 'Usuário';
        const lastName = nameParts.slice(1).join(' ') || 'VIP';

        const host = req.get('host') || '';
        const isPublicDomain = host && !host.includes('localhost') && !host.includes('127.0.0.1');

        const paymentPayload = {
            transaction_amount: SCRATCHCARD_PACK_PRICE_BRL,
            description: `${SCRATCHCARD_PACK_LABEL} - VORTEX VIP`,
            payment_method_id: 'pix',
            payer: {
                email: payerEmail,
                first_name: firstName,
                last_name: lastName,
                identification: {
                    type: 'CPF',
                    number: cleanCpf
                }
            },
            ...(isPublicDomain ? { notification_url: `${req.protocol}://${host}/api/mercadopago-webhook` } : {}),
            metadata: {
                type: 'scratchcard_pack',
                uid: String(uid),
                qty: SCRATCHCARD_PACK_QTY,
                amount: SCRATCHCARD_PACK_PRICE_BRL
            }
        };

        const mpRes = await fetch('https://api.mercadopago.com/v1/payments', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${mpAccessToken}`,
                'Content-Type': 'application/json',
                'X-Idempotency-Key': `${uid}_scratchcard_${Date.now()}`
            },
            body: JSON.stringify(paymentPayload)
        });

        const mpData = await mpRes.json();
        if (!mpRes.ok) {
            console.error('Erro Mercado Pago Pix Raspadinha:', mpData);
            return res.status(mpRes.status).json({
                error: mpData.message || 'Erro ao gerar Pix das Raspadinhas Milionárias.',
                details: mpData
            });
        }

        const pointOfInteraction = mpData.point_of_interaction || {};
        const transactionData = pointOfInteraction.transaction_data || {};

        if (db && mpData.id) {
            db.collection('scratchcard_payments').doc(String(mpData.id)).set({
                paymentId: String(mpData.id),
                uid: String(uid),
                qty: SCRATCHCARD_PACK_QTY,
                amount: SCRATCHCARD_PACK_PRICE_BRL,
                status: mpData.status || 'pending',
                credited: false,
                createdAt: Date.now()
            }, { merge: true }).catch(() => {});
        }

        res.json({
            id: mpData.id,
            status: mpData.status,
            qty: SCRATCHCARD_PACK_QTY,
            amount: SCRATCHCARD_PACK_PRICE_BRL,
            label: SCRATCHCARD_PACK_LABEL,
            qr_code: transactionData.qr_code || '',
            qr_code_base64: transactionData.qr_code_base64 || '',
            ticket_url: transactionData.ticket_url || ''
        });
    } catch (err) {
        console.error('Erro ao gerar Pix da Raspadinha:', err);
        res.status(500).json({ error: 'Erro interno ao gerar pagamento Pix das Raspadinhas.' });
    }
});

// 5g-3. Consulta de Status do Pix do Pacote de 10 Raspadinhas Milionárias
app.get('/api/scratchcard-payment-status/:id', async (req, res) => {
    const paymentId = req.params.id;
    if (!paymentId) return res.status(400).json({ error: 'ID do pagamento não informado.' });

    const mpAccessToken = requireMercadoPagoAccessToken(res);
    if (!mpAccessToken) return;

    try {
        const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
            headers: {
                'Authorization': `Bearer ${mpAccessToken}`
            }
        });
        const mpData = await mpRes.json();
        if (!mpRes.ok) {
            return res.status(mpRes.status).json(mpData);
        }

        let uid = mpData.metadata?.uid || '';
        let qty = Number(mpData.metadata?.qty || SCRATCHCARD_PACK_QTY);
        let amount = Number(mpData.transaction_amount || mpData.metadata?.amount || SCRATCHCARD_PACK_PRICE_BRL);

        if (!uid && db) {
            try {
                const paySnap = await db.collection('scratchcard_payments').doc(String(paymentId)).get();
                if (paySnap.exists) {
                    const pData = paySnap.data() || {};
                    uid = uid || pData.uid || '';
                    qty = Number(pData.qty || qty || SCRATCHCARD_PACK_QTY);
                    amount = Number(pData.amount || amount || SCRATCHCARD_PACK_PRICE_BRL);
                }
            } catch (_) {}
        }

        const isApproved = mpData.status === 'approved';
        let actRes = null;
        if (isApproved && uid && qty > 0) {
            actRes = await activateScratchcardPackInFirestore(uid, paymentId, qty, amount);
        }

        res.json({
            id: mpData.id,
            status: mpData.status,
            status_detail: mpData.status_detail,
            isApproved,
            uid: uid || null,
            qty: actRes?.qty || qty,
            amount: actRes?.amount || amount,
            newBalance: actRes?.newBalance ?? null,
            alreadyCredited: Boolean(actRes?.alreadyCredited),
            serverCredited: Boolean(actRes?.serverCredited)
        });
    } catch (err) {
        console.error('Erro ao verificar status do pagamento da Raspadinha:', err);
        res.status(500).json({ error: 'Erro ao consultar pagamento das Raspadinhas.' });
    }
});

// 5g-4. Criação de Pagamento Pix Real para Depósito do Baú / Tigrinho VIP (R$ 10,00 | R$ 20,00 | R$ 30,00)
app.post('/api/create-chest-deposit-pix', async (req, res) => {
    try {
        const mpAccessToken = requireMercadoPagoAccessToken(res);
        if (!mpAccessToken) return;

        const { uid, amount, name, cpf, email } = req.body || {};
        if (!uid) {
            return res.status(400).json({ error: 'UID do usuário é obrigatório.' });
        }

        const pack = CHEST_DEPOSIT_PACKS[Number(amount)];
        if (!pack) {
            return res.status(400).json({ error: 'Valor de depósito inválido. Escolha R$ 10,00, R$ 20,00 ou R$ 30,00.' });
        }

        const cleanCpf = String(cpf || '').replace(/\D/g, '');
        if (cleanCpf.length !== 11) {
            return res.status(400).json({ error: 'CPF inválido. Informe os 11 dígitos.' });
        }

        const payerEmail = (email && String(email).includes('@')) ? String(email).trim() : 'cliente@vortex.vip';
        const nameParts = String(name || 'Usuário VORTEX').trim().split(/\s+/);
        const firstName = nameParts[0] || 'Usuário';
        const lastName = nameParts.slice(1).join(' ') || 'VIP';

        const host = req.get('host') || '';
        const isPublicDomain = host && !host.includes('localhost') && !host.includes('127.0.0.1');

        const paymentPayload = {
            transaction_amount: pack.amount,
            description: `${pack.label} - VORTEX VIP`,
            payment_method_id: 'pix',
            payer: {
                email: payerEmail,
                first_name: firstName,
                last_name: lastName,
                identification: {
                    type: 'CPF',
                    number: cleanCpf
                }
            },
            ...(isPublicDomain ? { notification_url: `${req.protocol}://${host}/api/mercadopago-webhook` } : {}),
            metadata: {
                type: 'chest_deposit',
                uid: String(uid),
                amount: pack.amount
            }
        };

        const mpRes = await fetch('https://api.mercadopago.com/v1/payments', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${mpAccessToken}`,
                'Content-Type': 'application/json',
                'X-Idempotency-Key': `${uid}_chestdep_${pack.amount}_${Date.now()}`
            },
            body: JSON.stringify(paymentPayload)
        });

        const mpData = await mpRes.json();
        if (!mpRes.ok) {
            console.error('Erro Mercado Pago Pix Depósito Baú:', mpData);
            return res.status(mpRes.status).json({
                error: mpData.message || 'Erro ao gerar Pix de depósito.',
                details: mpData
            });
        }

        const pointOfInteraction = mpData.point_of_interaction || {};
        const transactionData = pointOfInteraction.transaction_data || {};

        if (db && mpData.id) {
            db.collection('chest_deposit_payments').doc(String(mpData.id)).set({
                paymentId: String(mpData.id),
                uid: String(uid),
                amount: pack.amount,
                status: mpData.status || 'pending',
                credited: false,
                createdAt: Date.now()
            }, { merge: true }).catch(() => {});
        }

        res.json({
            id: mpData.id,
            status: mpData.status,
            amount: pack.amount,
            label: pack.label,
            qr_code: transactionData.qr_code || '',
            qr_code_base64: transactionData.qr_code_base64 || '',
            ticket_url: transactionData.ticket_url || ''
        });
    } catch (err) {
        console.error('Erro ao gerar Pix de Depósito Baú:', err);
        res.status(500).json({ error: 'Erro interno ao gerar pagamento Pix de depósito.' });
    }
});

// 5g-5. Consulta de Status do Pix de Depósito do Baú / Tigrinho VIP
app.get('/api/chest-deposit-payment-status/:id', async (req, res) => {
    const paymentId = req.params.id;
    if (!paymentId) return res.status(400).json({ error: 'ID do pagamento não informado.' });

    const mpAccessToken = requireMercadoPagoAccessToken(res);
    if (!mpAccessToken) return;

    try {
        const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
            headers: {
                'Authorization': `Bearer ${mpAccessToken}`
            }
        });
        const mpData = await mpRes.json();
        if (!mpRes.ok) {
            return res.status(mpRes.status).json(mpData);
        }

        let uid = mpData.metadata?.uid || '';
        let amount = Number(mpData.transaction_amount || mpData.metadata?.amount || 0);

        if ((!uid || !amount) && db) {
            try {
                const paySnap = await db.collection('chest_deposit_payments').doc(String(paymentId)).get();
                if (paySnap.exists) {
                    const pData = paySnap.data() || {};
                    uid = uid || pData.uid || '';
                    amount = amount || Number(pData.amount || 0);
                }
            } catch (_) {}
        }

        const isApproved = mpData.status === 'approved';
        let actRes = null;
        if (isApproved && uid && amount > 0) {
            actRes = await activateChestDepositInFirestore(uid, paymentId, amount);
        }

        res.json({
            id: mpData.id,
            status: mpData.status,
            status_detail: mpData.status_detail,
            isApproved,
            uid: uid || null,
            amount: actRes?.amount || amount,
            newDepositBalance: actRes?.newDepositBalance ?? null,
            newDepositedTotal: actRes?.newDepositedTotal ?? null,
            refundableDepositBalance: actRes?.refundableDepositBalance ?? null,
            alreadyCredited: Boolean(actRes?.alreadyCredited),
            serverCredited: Boolean(actRes?.serverCredited)
        });
    } catch (err) {
        console.error('Erro ao verificar status do depósito Baú:', err);
        res.status(500).json({ error: 'Erro ao consultar pagamento de depósito.' });
    }
});

// 5h. Criação de Pagamento Pix Real para Planos PRO (R$ 19,90) e VIP (R$ 49,90)
app.post('/api/create-live-plan-pix', async (req, res) => {
    try {
        const mpAccessToken = requireMercadoPagoAccessToken(res);
        if (!mpAccessToken) return;

        const { uid, tier: rawTier, name, cpf, email } = req.body || {};
        if (!uid) {
            return res.status(400).json({ error: 'UID do usuário é obrigatório.' });
        }

        const normalizedTier = String(rawTier || '').toUpperCase();
        const plan = LIVE_SUBSCRIPTION_PLANS[normalizedTier];
        if (!plan) {
            return res.status(400).json({ error: 'Plano selecionado inválido. Escolha PRO ou VIP.' });
        }

        const cleanCpf = String(cpf || '').replace(/\D/g, '');
        if (cleanCpf.length !== 11) {
            return res.status(400).json({ error: 'CPF inválido. Informe os 11 dígitos.' });
        }

        const payerEmail = (email && String(email).includes('@')) ? String(email).trim() : 'cliente@vortex.vip';
        const nameParts = String(name || 'Usuário VORTEX').trim().split(/\s+/);
        const firstName = nameParts[0] || 'Usuário';
        const lastName = nameParts.slice(1).join(' ') || 'VIP';

        const host = req.get('host') || '';
        const isPublicDomain = host && !host.includes('localhost') && !host.includes('127.0.0.1');

        const paymentPayload = {
            transaction_amount: plan.amount,
            description: `${plan.label} - VORTEX VIP`,
            payment_method_id: 'pix',
            payer: {
                email: payerEmail,
                first_name: firstName,
                last_name: lastName,
                identification: {
                    type: 'CPF',
                    number: cleanCpf
                }
            },
            ...(isPublicDomain ? { notification_url: `${req.protocol}://${host}/api/mercadopago-webhook` } : {}),
            metadata: {
                type: 'live_plan',
                uid: String(uid),
                tier: plan.tier,
                amount: plan.amount
            }
        };

        const mpRes = await fetch('https://api.mercadopago.com/v1/payments', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${mpAccessToken}`,
                'Content-Type': 'application/json',
                'X-Idempotency-Key': `${uid}_plan_${plan.tier}_${Date.now()}`
            },
            body: JSON.stringify(paymentPayload)
        });

        const mpData = await mpRes.json();
        if (!mpRes.ok) {
            console.error('Erro Mercado Pago Pix Plano:', mpData);
            return res.status(mpRes.status).json({
                error: mpData.message || 'Erro ao gerar Pix do plano selecionado.',
                details: mpData
            });
        }

        const pointOfInteraction = mpData.point_of_interaction || {};
        const transactionData = pointOfInteraction.transaction_data || {};

        if (db && mpData.id) {
            db.collection('live_plan_payments').doc(String(mpData.id)).set({
                paymentId: String(mpData.id),
                uid: String(uid),
                tier: plan.tier,
                amount: plan.amount,
                status: mpData.status || 'pending',
                credited: false,
                createdAt: Date.now()
            }, { merge: true }).catch(() => {});
        }

        res.json({
            id: mpData.id,
            status: mpData.status,
            tier: plan.tier,
            amount: plan.amount,
            label: plan.label,
            qr_code: transactionData.qr_code || '',
            qr_code_base64: transactionData.qr_code_base64 || '',
            ticket_url: transactionData.ticket_url || ''
        });
    } catch (err) {
        console.error('Erro ao gerar Pix de Plano:', err);
        res.status(500).json({ error: 'Erro interno ao gerar pagamento Pix do plano.' });
    }
});

// 5i. Consulta de Status do Pix de Planos PRO / VIP
app.get('/api/live-plan-payment-status/:id', async (req, res) => {
    const paymentId = req.params.id;
    if (!paymentId) return res.status(400).json({ error: 'ID do pagamento não informado.' });

    const mpAccessToken = requireMercadoPagoAccessToken(res);
    if (!mpAccessToken) return;

    try {
        const mpRes = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
            headers: {
                'Authorization': `Bearer ${mpAccessToken}`
            }
        });
        const mpData = await mpRes.json();
        if (!mpRes.ok) {
            return res.status(mpRes.status).json(mpData);
        }

        let uid = mpData.metadata?.uid || '';
        let tier = String(mpData.metadata?.tier || '').toUpperCase();
        let amount = Number(mpData.transaction_amount || mpData.metadata?.amount || 0);

        if ((!uid || !tier) && db) {
            try {
                const paySnap = await db.collection('live_plan_payments').doc(String(paymentId)).get();
                if (paySnap.exists) {
                    const pData = paySnap.data() || {};
                    uid = uid || pData.uid || '';
                    tier = tier || String(pData.tier || '').toUpperCase();
                    amount = amount || Number(pData.amount || 0);
                }
            } catch (_) {}
        }

        const isApproved = mpData.status === 'approved';
        let actRes = null;
        if (isApproved && uid && (tier === 'PRO' || tier === 'VIP')) {
            actRes = await activateLivePlanInFirestore(uid, paymentId, tier, amount);
        }

        res.json({
            id: mpData.id,
            status: mpData.status,
            status_detail: mpData.status_detail,
            isApproved,
            uid: uid || null,
            tier: actRes?.tier || tier || null,
            amount: actRes?.amount || amount,
            planExpiresAt: actRes?.planExpiresAt || null,
            newCoinsBalance: actRes?.newCoinsBalance ?? null,
            alreadyCredited: Boolean(actRes?.alreadyCredited),
            serverCredited: Boolean(actRes?.serverCredited)
        });
    } catch (err) {
        console.error('Erro ao verificar status do pagamento do plano:', err);
        res.status(500).json({ error: 'Erro ao consultar pagamento do plano.' });
    }
});

/**
 * Notificações Push de Chamadas (Firebase Cloud Messaging)
 * Permite que o destinatário receba a chamada (com vibração e alerta) mesmo com o app fechado.
 */
const CALL_PUSH_MAX_AGE_MS = 90 * 1000;

function sanitizePushText(value, max = 60) {
    return String(value || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
}

// Diagnóstico: informa se o servidor está apto a enviar push
app.get('/api/push-status', (req, res) => {
    res.json({
        adminReady: Boolean(db),
        messagingReady: Boolean(adminMessaging)
    });
});

app.post('/api/notify-call', async (req, res) => {
    try {
        const callId = sanitizePushText(req.body?.callId, 128);
        if (!callId || callId.includes('/')) {
            return res.status(400).json({ error: 'callId inválido.' });
        }
        if (!db || !adminMessaging) {
            return res.status(503).json({ sent: 0, reason: 'push-unavailable', error: 'Servidor sem credenciais do Firebase Admin.' });
        }

        const callRef = db.collection('calls').doc(callId);
        const callSnap = await callRef.get();
        if (!callSnap.exists) {
            return res.status(404).json({ sent: 0, reason: 'call-not-found' });
        }

        const call = callSnap.data() || {};
        if (call.status !== 'ringing') {
            return res.json({ sent: 0, reason: 'not-ringing' });
        }
        if (!call.calleeUid || !call.callerUid) {
            return res.json({ sent: 0, reason: 'invalid-call' });
        }
        if (Date.now() - Number(call.createdAt || 0) > CALL_PUSH_MAX_AGE_MS) {
            return res.json({ sent: 0, reason: 'expired' });
        }
        if (call.pushSentAt) {
            return res.json({ sent: 0, reason: 'already-sent' });
        }

        // Respeita bloqueio: quem foi bloqueado não faz o celular do outro tocar
        const blockedSnap = await db.collection('users').doc(call.calleeUid).collection('blocked').doc(call.callerUid).get();
        if (blockedSnap.exists) {
            return res.json({ sent: 0, reason: 'blocked' });
        }

        const calleeSnap = await db.collection('users').doc(call.calleeUid).get();
        const rawTokens = calleeSnap.exists ? (calleeSnap.data().fcmTokens || []) : [];
        const tokens = [...new Set(rawTokens.filter(t => typeof t === 'string' && t.length > 20))];
        if (tokens.length === 0) {
            return res.json({ sent: 0, reason: 'no-tokens' });
        }

        await callRef.set({ pushSentAt: Date.now() }, { merge: true });

        const callerAvatar = typeof call.callerAvatar === 'string' && /^https?:\/\//.test(call.callerAvatar) && call.callerAvatar.length < 900
            ? call.callerAvatar
            : '';

        // Mensagem somente de dados: o Service Worker monta a notificação de chamada
        const response = await adminMessaging.sendEachForMulticast({
            tokens,
            data: {
                type: 'call',
                callId,
                callerUid: sanitizePushText(call.callerUid, 128),
                callerName: sanitizePushText(call.callerName, 60) || 'Contato VIP',
                callerAvatar,
                isVideo: call.type === 'audio' ? '0' : '1',
                url: `/?call=${encodeURIComponent(callId)}`
            },
            android: { priority: 'high', ttl: 45 * 1000 },
            webpush: { headers: { Urgency: 'high', TTL: '45' } }
        });

        // Remove tokens que não são mais válidos
        const invalidTokens = [];
        response.responses.forEach((r, idx) => {
            const code = r.error && r.error.code;
            if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token' || code === 'messaging/invalid-argument') {
                invalidTokens.push(tokens[idx]);
            }
        });
        if (invalidTokens.length && adminFieldValue) {
            await db.collection('users').doc(call.calleeUid).update({
                fcmTokens: adminFieldValue.arrayRemove(...invalidTokens)
            }).catch(() => {});
        }

        console.log(`[CALL-PUSH] Chamada ${callId}: ${response.successCount} enviada(s), ${response.failureCount} falha(s).`);
        res.json({ sent: response.successCount, failed: response.failureCount });
    } catch (err) {
        console.error('Erro na rota /api/notify-call:', err);
        res.status(500).json({ sent: 0, error: 'Erro interno ao enviar notificação da chamada.' });
    }
});

// 6. Exclusão Total de Conta de Usuário (Admin ou Próprio Usuário no VORTEX VIP)
app.post('/api/delete-user-account', async (req, res) => {
    try {
        const { targetUid, requesterUid, requesterEmail, deletedBy } = req.body || {};
        if (!targetUid) {
            return res.status(400).json({ error: 'UID do usuário a ser excluído é obrigatório.' });
        }

        const adminEmails = [
            'dxhub.oficial@gmail.com',
            'vortex.dx.oficial@gmail.com',
            'dxhubdigitalsuporte@gmail.com'
        ];

        const reqEmail = (requesterEmail || '').toLowerCase().trim();
        const isRequesterAdmin = adminEmails.includes(reqEmail);
        const isSelf = requesterUid && (requesterUid === targetUid);

        if (!isRequesterAdmin && !isSelf) {
            return res.status(403).json({ error: 'Acesso negado. Apenas o próprio usuário ou administradores podem apagar a conta.' });
        }

        console.log(`[DELETE-ACCOUNT] Iniciando exclusão completa da conta ${targetUid} solicitada por ${requesterEmail || requesterUid} (tipo: ${deletedBy || (isSelf ? 'self' : 'admin')})`);

        // 1. Deletar do Firebase Authentication (se Admin SDK disponível)
        if (adminAuth) {
            try {
                await adminAuth.deleteUser(targetUid);
                console.log(`[DELETE-ACCOUNT] Usuário ${targetUid} removido do Firebase Auth.`);
            } catch (authErr) {
                console.warn(`[DELETE-ACCOUNT] Aviso Firebase Auth deleteUser:`, authErr.message);
            }
        }

        // 2. Limpeza física no Firestore (se Firestore Admin SDK disponível)
        if (db) {
            try {
                const batch = db.batch();

                // Gravar tombstone definitivo em deleted_users para bloquear imediatamente em tempo real
                const deletedUserRef = db.collection('deleted_users').doc(targetUid);
                batch.set(deletedUserRef, {
                    uid: targetUid,
                    deleted: true,
                    deletedAt: Date.now(),
                    deletedBy: deletedBy || (isSelf ? 'self' : 'admin'),
                    requesterEmail: reqEmail || null
                }, { merge: true });

                // Deletar o documento do usuário
                const userRef = db.collection('users').doc(targetUid);
                batch.delete(userRef);

                await batch.commit().catch(e => console.warn('[DELETE-ACCOUNT] Erro no batch inicial:', e.message));

                // Excluir postagens do feed deste autor
                const postsSnap = await db.collection('posts').where('authorUid', '==', targetUid).get().catch(() => null);
                if (postsSnap && !postsSnap.empty) {
                    const pBatch = db.batch();
                    postsSnap.docs.forEach(d => pBatch.delete(d.ref));
                    await pBatch.commit().catch(() => {});
                }

                // Excluir stories do autor
                const storiesSnap = await db.collection('stories').where('authorUid', '==', targetUid).get().catch(() => null);
                if (storiesSnap && !storiesSnap.empty) {
                    const sBatch = db.batch();
                    storiesSnap.docs.forEach(d => sBatch.delete(d.ref));
                    await sBatch.commit().catch(() => {});
                }

                // Excluir grupos onde ele é criador
                const groupsSnap = await db.collection('groups').where('creatorUid', '==', targetUid).get().catch(() => null);
                if (groupsSnap && !groupsSnap.empty) {
                    const gBatch = db.batch();
                    groupsSnap.docs.forEach(d => gBatch.delete(d.ref));
                    await gBatch.commit().catch(() => {});
                }

                // Excluir solicitações de amizade
                const reqFromSnap = await db.collection('requests').where('fromUid', '==', targetUid).get().catch(() => null);
                if (reqFromSnap && !reqFromSnap.empty) {
                    const rBatch = db.batch();
                    reqFromSnap.docs.forEach(d => rBatch.delete(d.ref));
                    await rBatch.commit().catch(() => {});
                }
                const reqToSnap = await db.collection('requests').where('toUid', '==', targetUid).get().catch(() => null);
                if (reqToSnap && !reqToSnap.empty) {
                    const rBatch = db.batch();
                    reqToSnap.docs.forEach(d => rBatch.delete(d.ref));
                    await rBatch.commit().catch(() => {});
                }

                // Excluir notificações
                const notifsToSnap = await db.collection('notifications').where('toUid', '==', targetUid).get().catch(() => null);
                if (notifsToSnap && !notifsToSnap.empty) {
                    const nBatch = db.batch();
                    notifsToSnap.docs.forEach(d => nBatch.delete(d.ref));
                    await nBatch.commit().catch(() => {});
                }

                // Excluir reserva de usernames
                const uNamesSnap = await db.collection('usernames').where('uid', '==', targetUid).get().catch(() => null);
                if (uNamesSnap && !uNamesSnap.empty) {
                    const unBatch = db.batch();
                    uNamesSnap.docs.forEach(d => unBatch.delete(d.ref));
                    await unBatch.commit().catch(() => {});
                }
            } catch (dbErr) {
                console.error('[DELETE-ACCOUNT] Erro ao limpar coleções no Firestore:', dbErr);
            }
        }

        res.json({
            success: true,
            message: `Conta ${targetUid} apagada com sucesso para todos no VORTEX VIP ⚡.`
        });
    } catch (err) {
        console.error('Erro na rota /api/delete-user-account:', err);
        res.status(500).json({ error: 'Erro interno ao apagar conta do usuário.' });
    }
});

// 7. Troca Segura de E-mail & Transferência de Acesso da Conta pelo Painel ADM (sem criar conta nova e apagando o e-mail antigo)
app.post('/api/admin-transfer-account-email', async (req, res) => {
    try {
        const {
            sourceUid,
            oldEmail = '',
            newEmail = '',
            requesterUid = '',
            requesterEmail = '',
            deleteOldAuthEmail = true,
            reason = ''
        } = req.body || {};

        const adminEmails = [
            'dxhub.oficial@gmail.com',
            'vortex.dx.oficial@gmail.com',
            'dxhubdigitalsuporte@gmail.com'
        ];

        const reqEmail = String(requesterEmail || '').toLowerCase().trim();
        if (!adminEmails.includes(reqEmail)) {
            return res.status(403).json({
                error: 'Acesso negado. Apenas administradores autorizados podem transferir e-mail de conta.'
            });
        }

        const cleanSourceUid = String(sourceUid || '').trim();
        const cleanOldEmail = String(oldEmail || '').toLowerCase().trim();
        const cleanNewEmail = String(newEmail || '').toLowerCase().trim();

        if (!cleanSourceUid || !cleanNewEmail) {
            return res.status(400).json({ error: 'UID da conta antiga e novo e-mail são obrigatórios.' });
        }

        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
        if (!emailRegex.test(cleanNewEmail) || (cleanOldEmail && !emailRegex.test(cleanOldEmail))) {
            return res.status(400).json({ error: 'Formato de e-mail inválido para transferência.' });
        }

        if (cleanOldEmail && cleanOldEmail === cleanNewEmail) {
            return res.status(400).json({ error: 'O novo e-mail precisa ser diferente do e-mail antigo.' });
        }

        if (cleanOldEmail && adminEmails.includes(cleanOldEmail)) {
            return res.status(403).json({ error: 'Contas administrativas oficiais não podem ser transferidas por esta ferramenta.' });
        }

        let authTokensRevoked = false;
        let authOldEmailDeleted = false;

        if (adminAuth) {
            let oldAuthUser = null;
            if (cleanOldEmail && typeof adminAuth.getUserByEmail === 'function') {
                try {
                    oldAuthUser = await adminAuth.getUserByEmail(cleanOldEmail);
                } catch (_) {}
            }
            if (!oldAuthUser && typeof adminAuth.getUser === 'function') {
                try {
                    const candidate = await adminAuth.getUser(cleanSourceUid);
                    const candidateEmail = String(candidate?.email || '').toLowerCase().trim();
                    if (!cleanOldEmail || candidateEmail === cleanOldEmail) {
                        oldAuthUser = candidate;
                    }
                } catch (_) {}
            }

            if (oldAuthUser && oldAuthUser.uid) {
                try {
                    if (typeof adminAuth.revokeRefreshTokens === 'function') {
                        await adminAuth.revokeRefreshTokens(oldAuthUser.uid);
                        authTokensRevoked = true;
                    }
                } catch (revErr) {
                    console.warn('[ADMIN-TRANSFER] Aviso ao revogar tokens do Auth antigo:', revErr.message);
                }

                const resolvedOldEmail = String(oldAuthUser.email || '').toLowerCase().trim();
                if (deleteOldAuthEmail !== false && resolvedOldEmail && resolvedOldEmail === cleanOldEmail && resolvedOldEmail !== cleanNewEmail) {
                    try {
                        await adminAuth.deleteUser(oldAuthUser.uid);
                        authOldEmailDeleted = true;
                    } catch (delErr) {
                        console.warn('[ADMIN-TRANSFER] Aviso ao remover e-mail antigo do Firebase Auth:', delErr.message);
                    }
                }
            }
        }

        res.json({
            success: true,
            sourceUid: cleanSourceUid,
            oldEmail: cleanOldEmail,
            newEmail: cleanNewEmail,
            authTokensRevoked,
            authOldEmailDeleted,
            reason: String(reason || '').slice(0, 240),
            requesterUid: String(requesterUid || ''),
            message: `Acesso da conta ${cleanSourceUid} transferido para ${cleanNewEmail} com segurança.`
        });
    } catch (err) {
        console.error('Erro na rota /api/admin-transfer-account-email:', err);
        res.status(500).json({ error: 'Erro interno ao processar transferência segura de e-mail.' });
    }
});

// 8. Proxy Oficial da IA Quantum Master (VORTEX VIP — API ID a5e56e99-425d-4afe-99ad-f932a5a48510)
const DEFAULT_QUANTUM_MASTER_API_ID = 'a5e56e99-425d-4afe-99ad-f932a5a48510';
const DEFAULT_QUANTUM_MASTER_API_URL = 'https://ia-quantum-master.onrender.com/api/v1/chat';

function resolveQuantumMasterConfig(requestApiId = '') {
    const apiId = String(process.env.QUANTUM_MASTER_API_ID || requestApiId || DEFAULT_QUANTUM_MASTER_API_ID).trim();
    const rawApiKey = String(process.env.QUANTUM_MASTER_API_KEY || '').trim();
    const isKeyPlaceholder = !rawApiKey || /SUA_CHAVE/i.test(rawApiKey);
    const isKeyUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawApiKey);
    const apiKey = (!isKeyPlaceholder && !isKeyUuid && rawApiKey.startsWith('qm_live_')) ? rawApiKey : '';
    const pin = String(process.env.QUANTUM_MASTER_API_PIN || '').trim();
    const envRawUrl = String(process.env.QUANTUM_MASTER_API_URL || '').trim().replace(/\/+$/, '');
    const isExplicitPlaceholder = /COLE_AQUI_A_URL_DA_SUA_API/i.test(envRawUrl);
    const rawUrl = isExplicitPlaceholder ? '' : (envRawUrl || DEFAULT_QUANTUM_MASTER_API_URL);
    const hasValidScheme = /^https?:\/\//i.test(rawUrl);
    const targetUrl = (!isExplicitPlaceholder && rawUrl && hasValidScheme)
        ? ((/\/api(\/|$)/i.test(rawUrl) || rawUrl.toLowerCase().endsWith('/chat')) ? rawUrl : `${rawUrl}/api/v1/chat`)
        : '';
    return { apiId, apiKey, rawApiKey, isKeyUuid, pin, rawUrl, targetUrl };
}

app.get('/api/quantum-master-status', (req, res) => {
    const cfg = resolveQuantumMasterConfig();
    return res.json({
        ok: true,
        apiIdConfigured: Boolean(cfg.apiId),
        apiKeyConfigured: Boolean(cfg.apiKey),
        pinConfigured: Boolean(cfg.pin),
        remoteUrlConfigured: Boolean(cfg.targetUrl),
        mode: (cfg.targetUrl && cfg.apiKey && cfg.pin) ? 'remote_api' : 'local_brain_fallback'
    });
});

app.post('/api/quantum-master-chat', async (req, res) => {
    try {
        const {
            message = '',
            userName = '',
            useCase = 'rede-social',
            context = '',
            apiId = DEFAULT_QUANTUM_MASTER_API_ID,
            history = []
        } = req.body || {};

        const cleanMsg = String(message || '').trim();
        if (!cleanMsg) {
            return res.status(400).json({ ok: false, error: 'Mensagem é obrigatória para conversar com a IA Quantum Master.' });
        }

        const cfg = resolveQuantumMasterConfig(apiId);

        if (cfg.targetUrl && cfg.apiKey && cfg.pin) {
            try {
                const controller = typeof AbortController === 'function' ? new AbortController() : null;
                const timeoutId = controller ? setTimeout(() => controller.abort(), 12000) : null;
                const upstreamRes = await fetch(cfg.targetUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        apiKey: cfg.apiKey,
                        pin: cfg.pin,
                        useCase: String(useCase || 'rede-social'),
                        message: cleanMsg,
                        context: String(context || 'VORTEX VIP (DX Hub Digital) - Rede social com chat, Reels, Canais, Lives/PK, Catálogo, Jogos, Backup Google Drive e Planos VIP/PRO.')
                    }),
                    signal: controller ? controller.signal : undefined
                });
                if (timeoutId) clearTimeout(timeoutId);

                const upstreamData = await upstreamRes.json().catch(() => ({}));
                if (upstreamRes.ok && upstreamData && upstreamData.ok && typeof upstreamData.reply === 'string' && upstreamData.reply.trim()) {
                    return res.json({
                        ok: true,
                        reply: upstreamData.reply.trim(),
                        tokensRemaining: upstreamData.tokensRemaining ?? null,
                        apiId: cfg.apiId,
                        source: 'quantum_master_remote_api'
                    });
                }
            } catch (upErr) {
                console.warn('[QUANTUM-MASTER] Aviso ao chamar API remota:', upErr.message);
            }
        } else if (cfg.targetUrl && cfg.isKeyUuid) {
            console.warn('[QUANTUM-MASTER] QUANTUM_MASTER_API_KEY está usando um UUID interno; use a chave completa qm_live_... gerada na IA Quantum Master.');
        } else if (cfg.targetUrl && !cfg.pin) {
            console.warn('[QUANTUM-MASTER] QUANTUM_MASTER_API_PIN não configurado no servidor.');
        }

        return res.json({
            ok: false,
            fallbackToLocalBrain: true,
            apiId: cfg.apiId,
            remoteUrlConfigured: Boolean(cfg.targetUrl),
            apiKeyConfigured: Boolean(cfg.apiKey),
            pinConfigured: Boolean(cfg.pin),
            message: 'Usando motor nativo Quantum Master.'
        });
    } catch (err) {
        console.error('Erro na rota /api/quantum-master-chat:', err);
        return res.status(500).json({ ok: false, error: 'Erro interno ao processar mensagem da IA Quantum Master.' });
    }
});

// Fallback SPA
app.get('*', (req, res) => {
    const activeRoot = fs.existsSync(path.join(DIST_STATIC_DIR, 'index.html')) ? DIST_STATIC_DIR : PUBLIC_STATIC_DIR;
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    res.sendFile(path.join(activeRoot, 'index.html'));
});

// Exporta app para Cloud Functions ou inicia servidor se executado diretamente
export default app;

if (process.env.NODE_ENV !== 'test') {
    const server = app.listen(PORT, () => {
        console.log(`⚡ VORTEX VIP Server rodando na porta ${PORT}: http://localhost:${PORT} (static: ${path.basename(STATIC_ROOT)}/)`);
    });
    server.keepAliveTimeout = 65000;
    server.headersTimeout = 66000;
}
