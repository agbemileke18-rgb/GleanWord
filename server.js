require('dotenv').config();

const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');
const { DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const crypto = require('crypto');
const https = require('https');
const { isIP } = require('node:net');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { HttpsProxyAgent } = require('https-proxy-agent');
const mammoth = require('mammoth');
const { createCanvas, DOMMatrix, ImageData, Path2D } = require('@napi-rs/canvas');
globalThis.DOMMatrix ||= DOMMatrix;
globalThis.ImageData ||= ImageData;
globalThis.Path2D ||= Path2D;
const { PDFParse } = require('pdf-parse');
const app = express();

app.set('trust proxy', 1);

process.on('uncaughtException', error => {
    console.error('[process] Uncaught exception:', error?.stack || error);
    process.exit(1);
});

process.on('unhandledRejection', reason => {
    console.error(
        '[process] Unhandled promise rejection:',
        reason?.stack || reason
    );
});

app.use(cors({
    origin: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
}));
app.use(express.json());
app.use('/pdfjs', express.static(path.join(__dirname, 'node_modules', 'pdfjs-dist', 'build')));
app.get('/health', (_req, res) => res.status(200).json({ status: 'ok' }));

const supabaseAdmin = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY
);

const checkoutRateLimitBuckets = new Map();
const CHECKOUT_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const CHECKOUT_USER_RATE_LIMIT = 5;
const CHECKOUT_IP_RATE_LIMIT = 10;

async function requireVerifiedCheckoutUser(req, res, next) {
    const authorization = req.headers.authorization || '';
    const accessToken = authorization.match(/^Bearer\s+(.+)$/i)?.[1];
    if (!accessToken) return res.status(401).json({ error: 'Sign in before starting checkout.' });

    let user;
    try {
        const result = await supabaseAdmin.auth.getUser(accessToken);
        if (result.error || !result.data?.user) {
            return res.status(401).json({ error: 'Your session is invalid or has expired. Please sign in again.' });
        }
        user = result.data.user;
    } catch (error) {
        console.error('Could not validate checkout session:', error);
        return res.status(503).json({ error: 'Could not validate your session. Please try again.' });
    }
    if (!user.email || !user.email_confirmed_at) {
        return res.status(403).json({ error: 'Verify your email before starting checkout.' });
    }
    req.checkoutUser = user;
    return next();
}

function rateLimitCheckout(req, res, next) {
    const now = Date.now();
    const userKey = `user:${req.checkoutUser.id}`;
    const ipKey = `ip:${req.ip || req.socket.remoteAddress || 'unknown'}`;
    const limits = [
        [userKey, CHECKOUT_USER_RATE_LIMIT],
        [ipKey, CHECKOUT_IP_RATE_LIMIT]
    ];

    for (const [key] of limits) {
        const timestamps = checkoutRateLimitBuckets.get(key) || [];
        const recent = timestamps.filter(timestamp => now - timestamp < CHECKOUT_RATE_LIMIT_WINDOW_MS);
        checkoutRateLimitBuckets.set(key, recent);
    }

    for (const [key, limit] of limits) {
        if (checkoutRateLimitBuckets.get(key).length >= limit) {
            return res.status(429).json({ error: 'Too many checkout attempts. Please wait 15 minutes and try again.' });
        }
    }

    for (const [key] of limits) checkoutRateLimitBuckets.get(key).push(now);

    if (checkoutRateLimitBuckets.size > 5000) {
        for (const [key, timestamps] of checkoutRateLimitBuckets) {
            const active = timestamps.filter(timestamp => now - timestamp < CHECKOUT_RATE_LIMIT_WINDOW_MS);
            if (active.length) checkoutRateLimitBuckets.set(key, active);
            else checkoutRateLimitBuckets.delete(key);
        }
    }
    return next();
}

function getPriceInKobo(price) {
    const amountInNaira = Number(price);
    const amountInKobo = amountInNaira * 100;
    if (!Number.isFinite(amountInNaira) || amountInNaira <= 0 ||
        !Number.isSafeInteger(amountInKobo) || amountInKobo <= 0) {
        return null;
    }
    return amountInKobo;
}

function createPaystackReference(prefix) {
    return `${prefix}_${Date.now()}_${crypto.randomBytes(12).toString('hex')}`;
}

async function initializePaystackTransaction(payload) {
    const secretKey = process.env.PAYSTACK_SECRET_KEY;
    if (!secretKey) {
        throw Object.assign(new Error('Paystack checkout is not configured.'), { status: 503 });
    }

    const response = await fetch('https://api.paystack.co/transaction/initialize', {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${secretKey}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
    });
    const result = await response.json();
    if (!response.ok || !result.status || !result.data?.authorization_url) {
        console.error('Paystack transaction initialization failed:', result.message || response.statusText);
        throw Object.assign(new Error('Could not start Paystack checkout. Please try again.'), { status: 502 });
    }
    return result.data;
}

async function verifyPaystackTransaction(reference) {
    const secretKey = process.env.PAYSTACK_SECRET_KEY;
    if (!secretKey) throw new Error('Paystack transaction verification is not configured.');
    const response = await fetch(
        `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
        { headers: { Authorization: `Bearer ${secretKey}` } }
    );
    const result = await response.json();
    if (!response.ok || !result.status || result.data?.status !== 'success' ||
        result.data?.reference !== reference) {
        throw new Error('Paystack transaction verification failed.');
    }
    return result.data;
}

app.post('/api/payments/initialize', requireVerifiedCheckoutUser, rateLimitCheckout, async (req, res) => {
    try {
        const user = req.checkoutUser;
        const { type, workId, planId } = req.body || {};
        if (!['book', 'subscription'].includes(type)) {
            return res.status(400).json({ error: 'Choose a valid checkout type.' });
        }

        if (type === 'book') {
            if (typeof workId !== 'string' ||
                !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(workId)) {
                return res.status(400).json({ error: 'A valid book ID is required.' });
            }
            const [workResult, purchaseResult] = await Promise.all([
                supabaseAdmin
                    .from('works')
                    .select('id, title, price, author_id, access_type, status')
                    .eq('id', workId)
                    .maybeSingle(),
                supabaseAdmin
                    .from('user_purchases')
                    .select('id')
                    .eq('user_id', user.id)
                    .eq('corpus_id', workId)
                    .limit(1)
                    .maybeSingle()
            ]);
            const { data: work, error: workError } = workResult;
            if (workError) throw workError;
            const { data: existingPurchase, error: purchaseError } = purchaseResult;
            if (purchaseError) throw purchaseError;
            if (!work || work.access_type !== 'purchase' ||
                !['approved', 'Approved'].includes(work.status)) {
                return res.status(404).json({ error: 'This paid book is not available for purchase.' });
            }
            if (work.author_id === user.id) {
                return res.status(409).json({ error: 'Authors already have access to their own books.' });
            }
            const amount = getPriceInKobo(work.price);
            if (!amount) return res.status(409).json({ error: 'This book has an invalid price and cannot be purchased.' });
            if (existingPurchase) return res.status(409).json({ error: 'You already own this book.' });

            const { data: authorProfile, error: profileError } = await supabaseAdmin
                .from('profiles')
                .select('paystack_subaccount_code, payout_region, intl_payout_details')
                .eq('id', work.author_id)
                .maybeSingle();
            if (profileError) throw profileError;

            const subaccount = authorProfile?.payout_region === 'international'
                ? null
                : authorProfile?.paystack_subaccount_code;
            const hasInternationalPayout = authorProfile?.payout_region === 'international' &&
                Boolean(authorProfile?.intl_payout_details);
            if (!subaccount && !hasInternationalPayout) {
                return res.status(409).json({ error: 'This author has not configured a payout account.' });
            }

            const reference = createPaystackReference('gw');
            const callbackUrl = process.env.PAYSTACK_CALLBACK_URL?.trim();
            const paystackData = await initializePaystackTransaction({
                email: user.email,
                amount,
                currency: 'NGN',
                reference,
                ...(callbackUrl ? { callback_url: callbackUrl } : {}),
                ...(subaccount ? { subaccount } : {}),
                metadata: {
                    user_id: user.id,
                    email: user.email.trim().toLowerCase(),
                    work_id: work.id,
                    flow_type: 'book'
                }
            });
            return res.json({
                authorization_url: paystackData.authorization_url,
                reference: paystackData.reference
            });
        }

        if (typeof planId !== 'string' || !planId.trim()) {
            return res.status(400).json({ error: 'A subscription plan is required.' });
        }
        const [profileResult, planResult] = await Promise.all([
            supabaseAdmin
                .from('profiles')
                .select('is_subscribed')
                .eq('id', user.id)
                .maybeSingle(),
            supabaseAdmin
                .from('subscription_plans')
                .select('id, amount_ngn, paystack_plan_code, active')
                .eq('id', planId.trim())
                .maybeSingle()
        ]);
        const { data: profile, error: profileError } = profileResult;
        if (profileError) throw profileError;
        if (profile?.is_subscribed === true) {
            return res.status(409).json({ error: 'You already have an active subscription.' });
        }
        const { data: plan, error: planError } = planResult;
        if (planError) throw planError;
        if (!plan || plan.active !== true) {
            return res.status(404).json({ error: 'This subscription plan is not available.' });
        }
        const amount = getPriceInKobo(plan.amount_ngn);
        if (!amount || !plan.paystack_plan_code) {
            return res.status(409).json({ error: 'This subscription plan has invalid payment details.' });
        }

        const secretKey = process.env.PAYSTACK_SECRET_KEY;
        if (!secretKey) throw Object.assign(new Error('Paystack checkout is not configured.'), { status: 503 });
        const planResponse = await fetch(
            `https://api.paystack.co/plan/${encodeURIComponent(plan.paystack_plan_code)}`,
            { headers: { Authorization: `Bearer ${secretKey}` } }
        );
        const paystackPlanResult = await planResponse.json();
        if (!planResponse.ok || !paystackPlanResult.status ||
            Number(paystackPlanResult.data?.amount) !== amount ||
            String(paystackPlanResult.data?.currency || '').toUpperCase() !== 'NGN') {
            console.error('Configured Paystack plan amount does not match the Supabase plan.');
            return res.status(409).json({ error: 'This subscription plan is not configured for the current price.' });
        }

        const reference = createPaystackReference('gw_sub');
        const callbackUrl = process.env.PAYSTACK_CALLBACK_URL?.trim();
        const paystackData = await initializePaystackTransaction({
            email: user.email,
            amount,
            currency: 'NGN',
            plan: plan.paystack_plan_code,
            reference,
            ...(callbackUrl ? { callback_url: callbackUrl } : {}),
            metadata: {
                user_id: user.id,
                email: user.email.trim().toLowerCase(),
                plan_id: plan.id,
                flow_type: 'subscription'
            }
        });
        return res.json({
            authorization_url: paystackData.authorization_url,
            reference: paystackData.reference
        });
    } catch (error) {
        console.error('Paystack checkout initialization failed:', error?.stack || error);
        return res.status(error.status || 500).json({
            error: error.message || 'Could not start checkout.'
        });
    }
});

const MAX_SMALL_BOOK_UPLOAD_BYTES = 50 * 1024 * 1024;
const R2_UPLOAD_THRESHOLD_BYTES = 45 * 1024 * 1024;
const MAX_BOOK_UPLOAD_BYTES = 150 * 1024 * 1024;
const TEXT_DOCUMENT_CATEGORIES = ['novel', 'grammar', 'literature', 'poetry'];
const SUPPORTED_DOCUMENT_CATEGORIES = [...TEXT_DOCUMENT_CATEGORIES, 'comic'];

function getR2Config() {
    const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY } = process.env;
    if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY) {
        const error = new Error('R2 storage is not configured.');
        error.status = 503;
        throw error;
    }
    return {
        bucket: process.env.R2_BUCKET_NAME || 'gleanword-bucket',
        client: new S3Client({
            region: 'auto',
            endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
            credentials: {
                accessKeyId: R2_ACCESS_KEY_ID,
                secretAccessKey: R2_SECRET_ACCESS_KEY
            }
        })
    };
}

async function headR2Object(objectKey) {
    const { bucket, client } = getR2Config();
    try {
        return await client.send(new HeadObjectCommand({
            Bucket: bucket,
            Key: objectKey
        }));
    } catch (error) {
        if (error.name === 'NotFound' || error.name === 'NoSuchKey' ||
            error.$metadata?.httpStatusCode === 404) {
            throw Object.assign(new Error('The R2 upload could not be found. Upload the source file before finalizing.'), {
                status: 400
            });
        }
        throw error;
    }
}

async function readR2Object(objectKey) {
    const { bucket, client } = getR2Config();
    const object = await client.send(new GetObjectCommand({
        Bucket: bucket,
        Key: objectKey
    }));
    if (!object.Body) throw new Error('The R2 source object has no content.');
    if (Number(object.ContentLength) > MAX_BOOK_UPLOAD_BYTES) {
        throw Object.assign(new Error('The source file exceeds the 150 MiB limit.'), { status: 413 });
    }
    const bytes = await object.Body.transformToByteArray();
    const buffer = Buffer.from(bytes);
    if (buffer.length > MAX_BOOK_UPLOAD_BYTES) {
        throw Object.assign(new Error('The source file exceeds the 150 MiB limit.'), { status: 413 });
    }
    return { buffer, contentType: object.ContentType || null };
}

async function listR2Objects(prefix) {
    const { bucket, client } = getR2Config();
    const keys = [];
    let continuationToken;
    do {
        const result = await client.send(new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            ContinuationToken: continuationToken
        }));
        keys.push(...(result.Contents || []).map(object => object.Key).filter(Boolean));
        continuationToken = result.IsTruncated ? result.NextContinuationToken : undefined;
    } while (continuationToken);
    return { bucket, client, keys };
}

function logImportSupabaseError(requestId, stage, error) {
    console.error(`[import:${requestId}] ${stage} Supabase error`, {
        message: error?.message,
        details: error?.details,
        hint: error?.hint,
        code: error?.code,
        error
    });
}

async function runImportSupabaseOperation(requestId, stage, operation) {
    console.log(`[import:${requestId}] ${stage}: started`);
    try {
        const result = await operation();
        console.log(`[import:${requestId}] ${stage}: Supabase result`, {
            data: result?.data ?? null,
            error: result?.error ?? null
        });
        if (result?.error) {
            logImportSupabaseError(requestId, stage, result.error);
        } else {
            console.log(`[import:${requestId}] ${stage}: completed`);
        }
        return result;
    } catch (error) {
        console.error(`[import:${requestId}] ${stage}: threw`, error?.stack || error);
        throw error;
    }
}

const BANK_CODE_TO_NAME = {
  '058': 'Guaranty Trust Bank (GTB)',
  '057': 'Zenith Bank',
  '044': 'Access Bank',
  '033': 'United Bank for Africa (UBA)',
  '011': 'First Bank of Nigeria',
  '214': 'First City Monument Bank (FCMB)',
  '070': 'Fidelity Bank',
  '035': 'Wema Bank',
  '232': 'Sterling Bank',
  '50211': 'Kuda MFB',
  '50515': 'Moniepoint MFB',
  '999992': 'OPay',
  '999991': 'PalmPay'
};

const INTERNATIONAL_PAYOUT_REQUIREMENTS = {
    USD: { bankName: true, accountBank: false, routingNumber: true, swiftCode: false, address: false },
    GBP: { bankName: true, accountBank: false, routingNumber: false, swiftCode: false, address: false },
    EUR: { bankName: true, accountBank: false, routingNumber: false, swiftCode: false, address: false },
    GHS: { bankName: false, accountBank: true, routingNumber: false, swiftCode: false, address: false, branchCode: true },
    KES: { bankName: false, accountBank: true, routingNumber: false, swiftCode: false, address: false },
    ZAR: { bankName: false, accountBank: true, routingNumber: false, swiftCode: false, address: false },
    UGX: { bankName: false, accountBank: true, routingNumber: false, swiftCode: false, address: false, branchCode: true },
    TZS: { bankName: false, accountBank: true, routingNumber: false, swiftCode: false, address: false, branchCode: true },
    RWF: { bankName: false, accountBank: true, routingNumber: false, swiftCode: false, address: false, branchCode: true },
    XAF: { bankName: false, accountBank: true, routingNumber: false, swiftCode: false, address: false, branchCode: true },
    XOF: { bankName: false, accountBank: true, routingNumber: false, swiftCode: false, address: false, branchCode: true }
};

async function createFlutterwaveTransfer(transferDetails) {
    const body = JSON.stringify(transferDetails);
    const responseData = await requestFlutterwaveApi(
        'https://api.flutterwave.com/v3/transfers',
        'POST',
        body
    );

    const { statusCode, data } = responseData;
    if (statusCode < 200 || statusCode >= 300) {
        throw new Error(data?.message || `Flutterwave transfer request failed with status ${statusCode}.`);
    }
    if (data?.status !== 'success') {
        throw new Error(data?.message || 'Flutterwave did not create the transfer.');
    }

    return data;
}

function requestFlutterwaveApi(url, method, body) {
    const headers = {
        Authorization: `Bearer ${process.env.FLW_SECRET_KEY}`,
        Accept: 'application/json'
    };
    if (body) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(body);
    }

    return new Promise((resolve, reject) => {
        const request = https.request(url, {
            method,
            headers,
            agent: process.env.FIXIE_URL ? new HttpsProxyAgent(process.env.FIXIE_URL) : undefined
        }, response => {
            let responseBody = '';
            response.setEncoding('utf8');
            response.on('data', chunk => { responseBody += chunk; });
            response.on('end', () => {
                try {
                    resolve({ statusCode: response.statusCode, data: JSON.parse(responseBody) });
                } catch (err) {
                    reject(new Error(`Invalid JSON response from Flutterwave: ${err.message}`));
                }
            });
        });

        request.setTimeout(15000, () => request.destroy(new Error('Flutterwave request timed out.')));
        request.on('error', reject);
        request.end(body);
    });
}

async function getFlutterwaveConvertedAmount(amount, destinationCurrency) {
    const ratesUrl = new URL('https://api.flutterwave.com/v3/transfers/rates');
    ratesUrl.searchParams.set('amount', String(amount));
    ratesUrl.searchParams.set('destination_currency', destinationCurrency);
    ratesUrl.searchParams.set('source_currency', 'NGN');

    let rateError;
    try {
        const { statusCode, data } = await requestFlutterwaveApi(ratesUrl, 'GET');
        if (statusCode < 200 || statusCode >= 300 || data?.status !== 'success') {
            throw new Error(data?.message || `Flutterwave FX request failed with status ${statusCode}.`);
        }

        const quote = Array.isArray(data.data) ? data.data[0] : data.data;
        const convertedQuote = Number(quote?.destination?.amount);
        if (Number.isFinite(convertedQuote) && convertedQuote > 0) {
            return Number(convertedQuote.toFixed(2));
        }

        const rate = Number(quote?.rate);
        const convertedByRate = amount * rate;
        if (Number.isFinite(rate) && rate > 0 && Number.isFinite(convertedByRate) && convertedByRate > 0) {
            return Number(convertedByRate.toFixed(2));
        }
        throw new Error('Flutterwave returned an invalid NGN conversion quote.');
    } catch (err) {
        rateError = err;
    }

    // Fallback rates are destination-currency units per one NGN.
    const fallbackRateName = `NGN_${destinationCurrency}_RATE`;
    const fallbackRateValue = process.env[fallbackRateName];
    if (fallbackRateValue != null && fallbackRateValue.trim() !== '') {
        const fallbackRate = Number(fallbackRateValue);
        const convertedByFallback = amount * fallbackRate;
        if (Number.isFinite(fallbackRate) && fallbackRate > 0 &&
            Number.isFinite(convertedByFallback) && convertedByFallback > 0) {
            console.warn(`Flutterwave FX lookup failed; using configured ${fallbackRateName} fallback.`);
            return Number(convertedByFallback.toFixed(2));
        }
        throw new Error(`Configured ${fallbackRateName} must be a positive destination-currency-per-NGN rate.`);
    }

    throw new Error(
        `Unable to convert NGN royalty to ${destinationCurrency}; Flutterwave FX lookup failed and ${fallbackRateName} is not configured: ${rateError.message}`
    );
}

function getFlutterwaveCallbackUrl() {
    const configuredUrl = process.env.APP_URL || process.env.RENDER_EXTERNAL_URL;
    if (!configuredUrl) return null;

    try {
        const baseUrl = new URL(configuredUrl);
        const hostname = baseUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
        if (baseUrl.protocol !== 'https:' || baseUrl.username || baseUrl.password ||
            baseUrl.search || baseUrl.hash || !hostname.includes('.') || isIP(hostname) ||
            /(?:^|\.)(?:localhost|local|internal|test|invalid|example)$/.test(hostname)) {
            throw new Error('Callback URL must use a public HTTPS hostname.');
        }
        return new URL('/api/flutterwave-webhook', baseUrl.origin).toString();
    } catch (err) {
        console.warn(`Flutterwave callback URL omitted: ${err.message}`);
        return null;
    }
}

function createFlutterwaveReference(reference) {
    return `GW-${crypto.createHash('sha256').update(String(reference)).digest('hex').slice(0, 32)}`;
}

async function requestMatchesUser(req, userId) {
    const authorization = req.headers.authorization || '';
    const accessToken = authorization.match(/^Bearer\s+(.+)$/i)?.[1];
    if (!accessToken || !userId) return false;

    const { data: { user }, error } = await supabaseAdmin.auth.getUser(accessToken);
    return !error && user?.id === userId;
}

async function listStorageFilesRecursively(bucketName, folderPath) {
    const files = [];
    const folders = [folderPath];

    while (folders.length > 0) {
        const currentFolder = folders.pop();
        let offset = 0;

        while (true) {
            const { data, error } = await supabaseAdmin.storage
                .from(bucketName)
                .list(currentFolder, { limit: 1000, offset });
            if (error) throw error;

            const entries = data || [];
            for (const entry of entries) {
                const entryPath = `${currentFolder}/${entry.name}`;
                if (entry.id === null) {
                    folders.push(entryPath);
                } else {
                    files.push(entryPath);
                }
            }

            if (entries.length < 1000) break;
            offset += entries.length;
        }
    }

    return files;
}

app.post('/api/author/manage-work', async (req, res) => {
    try {
        const authorization = req.headers.authorization || '';
        const accessToken = authorization.match(/^Bearer\s+(.+)$/i)?.[1];
        if (!accessToken) return res.status(401).json({ error: 'Sign in to manage this work.' });

        const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(accessToken);
        if (authError || !user) return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });

        const { workId, action } = req.body || {};
        if (typeof workId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(workId)) {
            return res.status(400).json({ error: 'A valid work ID is required.' });
        }
        if (!['inspect', 'unpublish', 'archive', 'republish', 'delete'].includes(action)) {
            return res.status(400).json({ error: 'Unsupported work management action.' });
        }

        const { data: work, error: workError } = await supabaseAdmin
            .from('works')
            .select('id, author_id, status, source_file_path, source_file_provider')
            .eq('id', workId)
            .eq('author_id', user.id)
            .maybeSingle();
        if (workError) throw workError;
        if (!work) return res.status(404).json({ error: 'This work was not found for your account.' });

        const getPurchaseCount = async () => {
            const { count, error } = await supabaseAdmin
                .from('user_purchases')
                .select('corpus_id', { count: 'exact', head: true })
                .eq('corpus_id', work.id);
            if (error) throw error;
            if (!Number.isInteger(count)) throw new Error('Could not determine the completed purchase count.');
            return count;
        };
        let purchaseCount = await getPurchaseCount();

        if (action === 'inspect') {
            return res.json({ workId: work.id, status: work.status, purchaseCount });
        }

        const updateStatus = async status => {
            const { data, error } = await supabaseAdmin
                .from('works')
                .update({ status })
                .eq('id', work.id)
                .eq('author_id', user.id)
                .select('id, status')
                .single();
            if (error) throw error;
            return data;
        };

        if (action === 'unpublish') {
            if (work.status === 'unpublished') {
                return res.json({ workId: work.id, status: work.status, purchaseCount });
            }
            if (!['approved', 'Approved'].includes(work.status)) {
                return res.status(409).json({ error: 'Only published works can be unpublished.' });
            }
            const updatedWork = await updateStatus('unpublished');
            return res.json({ workId: updatedWork.id, status: updatedWork.status, purchaseCount });
        }

        if (action === 'archive') {
            if (purchaseCount < 1) {
                return res.status(409).json({ error: 'Archive is for works with completed purchases. You can unpublish or delete this work instead.' });
            }
            if (work.status === 'archived') {
                return res.json({ workId: work.id, status: work.status, purchaseCount });
            }
            const updatedWork = await updateStatus('archived');
            return res.json({ workId: updatedWork.id, status: updatedWork.status, purchaseCount });
        }

        if (action === 'republish') {
            if (!['unpublished', 'archived'].includes(work.status)) {
                return res.status(409).json({ error: 'Only unpublished or archived works can be submitted for review.' });
            }
            const updatedWork = await updateStatus('pending');
            return res.json({
                workId: updatedWork.id,
                status: updatedWork.status,
                purchaseCount,
                message: 'Your work has been submitted for review and will return to the storefront after approval.'
            });
        }

        if (purchaseCount > 0) {
            return res.status(409).json({
                error: 'This work has completed purchases and cannot be permanently deleted. Archive it to stop new sales while preserving buyers’ library access.'
            });
        }

        if (['approved', 'Approved'].includes(work.status)) {
            await updateStatus('unpublished');
            purchaseCount = await getPurchaseCount();
            if (purchaseCount > 0) {
                return res.status(409).json({
                    error: 'A purchase completed while deletion was starting. The work has been unpublished and must be archived instead.'
                });
            }
        }

        const uploadPrefix = `${user.id}/${work.id}`;
        if (work.source_file_path && work.source_file_provider !== 'r2' &&
            !work.source_file_path.startsWith(`${uploadPrefix}/`)) {
            throw new Error('The saved source file path is outside this author’s work folder; deletion was stopped.');
        }
        const [rawFiles, comicFiles] = await Promise.all([
            listStorageFilesRecursively('book-uploads', uploadPrefix),
            listStorageFilesRecursively('comic-pages', work.id)
        ]);
        if (work.source_file_path && work.source_file_provider !== 'r2') rawFiles.push(work.source_file_path);

        if (work.source_file_provider === 'r2') {
            if (!work.source_file_path?.startsWith(`${uploadPrefix}/`)) {
                throw new Error('The saved R2 source key is outside this author’s work folder; deletion was stopped.');
            }
            const { bucket, client, keys } = await listR2Objects(`${uploadPrefix}/`);
            if (!keys.includes(work.source_file_path)) keys.push(work.source_file_path);
            for (let offset = 0; offset < keys.length; offset += 1000) {
                const result = await client.send(new DeleteObjectsCommand({
                    Bucket: bucket,
                    Delete: {
                        Objects: keys.slice(offset, offset + 1000).map(Key => ({ Key })),
                        Quiet: true
                    }
                }));
                if (result.Errors?.length) {
                    throw new Error(`Could not remove R2 source object ${result.Errors[0].Key}: ${result.Errors[0].Message}`);
                }
            }
        }

        for (const [bucketName, paths] of [
            ['book-uploads', [...new Set(rawFiles)]],
            ['comic-pages', [...new Set(comicFiles)]]
        ]) {
            for (let offset = 0; offset < paths.length; offset += 1000) {
                const { error } = await supabaseAdmin.storage
                    .from(bucketName)
                    .remove(paths.slice(offset, offset + 1000));
                if (error) throw error;
            }
        }

        const { error: chaptersError } = await supabaseAdmin
            .from('chapters')
            .delete()
            .eq('work_id', work.id);
        if (chaptersError) throw chaptersError;

        const { error: comicPagesError } = await supabaseAdmin
            .from('comic_pages')
            .delete()
            .eq('book_id', work.id);
        if (comicPagesError) throw comicPagesError;

        const { data: deletedWork, error: deleteWorkError } = await supabaseAdmin
            .from('works')
            .delete()
            .eq('id', work.id)
            .eq('author_id', user.id)
            .select('id')
            .single();
        if (deleteWorkError) throw deleteWorkError;

        return res.json({ workId: deletedWork.id, deleted: true });
    } catch (error) {
        console.error('Author work management failed:', error?.stack || error);
        return res.status(500).json({ error: error.message || 'Could not update this work.' });
    }
});

function splitDocumentIntoSections(text, category, pdfPages = []) {
    const rawPages = String(text || '')
        .replace(/\u0000/g, '')
        .replace(/\r\n?/g, '\n')
        .split(/\f+/)
        .map(page => page.trim())
        .filter(Boolean);
    const normalizedText = rawPages
        .join('\n\n')
        .trim();
    const headingPattern = /^(?:(?:chapter|part|section|book|act|scene)\s+(?:\d+|[ivxlcdm]+|[a-z]+)(?:\s*[:.\-–—]\s*.*)?|prologue|epilogue)\s*$/i;
    const lines = normalizedText.split('\n');
    const sections = [];
    let activeTitle = null;
    let activeLines = [];

    const pushSection = () => {
        const content = activeLines.join('\n').trim();
        if (content) {
            sections.push({
                title: activeTitle || (category === 'poetry' ? `Poem ${sections.length + 1}` : `Section ${sections.length + 1}`),
                content
            });
        }
    };

    for (const line of lines) {
        const trimmedLine = line.trim();
        if (trimmedLine.length <= 120 && headingPattern.test(trimmedLine)) {
            pushSection();
            activeTitle = trimmedLine;
            activeLines = [];
        } else {
            activeLines.push(line);
        }
    }
    pushSection();

    if (sections.length > 1 || (sections.length === 1 && activeTitle)) {
        return sections;
    }

    const pageSections = (pdfPages.length > 1 ? pdfPages : rawPages.length > 1 ? rawPages : [])
        .map(page => String(page || '').replace(/\u0000/g, '').replace(/\r\n?/g, '\n').trim())
        .filter(Boolean);

    if (pageSections.length > 1) {
        return pageSections.map((content, index) => ({
            title: category === 'poetry' ? `Poem ${index + 1}` : `Section ${index + 1}`,
            content
        }));
    }

    if (!normalizedText) return [];
    return [{
        title: category === 'poetry' ? 'Poem 1' : 'Beginning',
        content: normalizedText
    }];
}

async function insertRowsInBatches(tableName, rows, requestId) {
    for (let offset = 0; offset < rows.length; offset += 100) {
        const batchNumber = Math.floor(offset / 100) + 1;
        const { error } = await runImportSupabaseOperation(
            requestId,
            `${tableName} insert batch ${batchNumber} (${Math.min(offset + 100, rows.length)}/${rows.length} rows)`,
            () => supabaseAdmin
                .from(tableName)
                .insert(rows.slice(offset, offset + 100))
                .select(tableName === 'comic_pages'
                    ? 'id, book_id, chapter_number, page_number, image_url, created_at'
                    : 'id, work_id, chapter_number, title')
        );
        if (error) return error;
    }
    return null;
}

async function extractDocumentSections(buffer, fileType, category) {
    if (fileType === 'docx') {
        const result = await mammoth.convertToHtml({ buffer }, {
            styleMap: ["br[type='page'] => hr:fresh"]
        });
        const text = result.value
            .replace(/<hr\b[^>]*\/?>/gi, '\f')
            .replace(/<br\b[^>]*\/?>/gi, '\n')
            .replace(/<\/(?:p|h[1-6]|li|div|blockquote|pre)>/gi, '\n\n')
            .replace(/<li\b[^>]*>/gi, '- ')
            .replace(/<[^>]+>/g, '')
            .replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (entity, value) => {
                if (value[0] === '#') {
                    const codePoint = value[1].toLowerCase() === 'x'
                        ? parseInt(value.slice(2), 16)
                        : parseInt(value.slice(1), 10);
                    return Number.isFinite(codePoint) && codePoint <= 0x10ffff
                        ? String.fromCodePoint(codePoint)
                        : entity;
                }
                return {
                    amp: '&',
                    lt: '<',
                    gt: '>',
                    quot: '"',
                    apos: "'",
                    nbsp: '\u00a0'
                }[value.toLowerCase()] || entity;
            });
        return splitDocumentIntoSections(text, category);
    }

    const parser = new PDFParse({ data: new Uint8Array(buffer) });
    try {
        const result = await parser.getText();
        if (category === 'comic') {
            return { pageCount: result.total };
        }
        return splitDocumentIntoSections(
            result.text,
            category,
            result.pages.map(page => page.text)
        );
    } finally {
        await parser.destroy();
    }
}

async function renderComicPdfPages(buffer, onPage, onPageStart = () => {}, onRenderStage = () => {}, requestId) {
    const tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'gleanword-comic-'));
    const pdfPath = path.join(tempDirectory, 'source.pdf');
    const outputDirectory = path.join(tempDirectory, 'pages');
    await fs.mkdir(outputDirectory);
    await fs.writeFile(pdfPath, buffer);

    try {
        const child = spawn(process.execPath, [
            path.join(__dirname, 'render-comic-pdf.js'),
            pdfPath,
            outputDirectory
        ], {
            cwd: __dirname,
            stdio: ['ignore', 'pipe', 'pipe']
        });

        let outputBuffer = '';
        let completedPageCount = null;
        let rendererError = null;
        let lastRendererStage = 'renderer startup';
        const renderedPages = [];

        child.stdout.setEncoding('utf8');
        child.stdout.on('data', chunk => {
            outputBuffer += chunk;
            const lines = outputBuffer.split(/\r?\n/);
            outputBuffer = lines.pop() || '';
            for (const line of lines) {
                if (!line) continue;
                try {
                    const event = JSON.parse(line);
                    if (event.type === 'stage') {
                        lastRendererStage = event.stage;
                        if (event.pageNumber) onPageStart(event.pageNumber);
                        onRenderStage(event.stage, event);
                    } else if (event.type === 'page') {
                        renderedPages.push(event);
                        onRenderStage('PDF page rendered in isolated process', event);
                    } else if (event.type === 'complete') {
                        completedPageCount = event.pageCount;
                    } else if (event.type === 'error') {
                        rendererError = new Error(event.message);
                        rendererError.stack = event.stack || rendererError.stack;
                    }
                } catch (error) {
                    rendererError = new Error(`Invalid output from PDF renderer: ${error.message}`);
                    child.kill();
                }
            }
        });

        child.stderr.setEncoding('utf8');
        child.stderr.on('data', chunk => {
            console.error(`[import:${requestId}] PDF renderer stderr: ${chunk.trimEnd()}`);
        });

        const childResult = await new Promise((resolve, reject) => {
            let timedOut = false;
            const timeout = setTimeout(() => {
                timedOut = true;
                child.kill();
            }, 15 * 60 * 1000);
            timeout.unref();
            child.once('error', error => {
                clearTimeout(timeout);
                reject(error);
            });
            child.once('close', (code, signal) => {
                clearTimeout(timeout);
                if (timedOut) {
                    reject(new Error('Comic PDF rendering exceeded its 15-minute timeout.'));
                } else {
                    resolve({ code, signal });
                }
            });
        });

        if (outputBuffer.trim()) {
            try {
                const event = JSON.parse(outputBuffer);
                if (event.type === 'error') {
                    rendererError = new Error(event.message);
                    rendererError.stack = event.stack || rendererError.stack;
                } else if (event.type === 'complete') {
                    completedPageCount = event.pageCount;
                }
            } catch (error) {
                rendererError ||= new Error(`Invalid final output from PDF renderer: ${error.message}`);
            }
        }

        if (rendererError) throw rendererError;
        if (childResult.code !== 0) {
            throw new Error(
                `Isolated PDF renderer exited with code ${childResult.code ?? 'unknown'}` +
                `${childResult.signal ? ` (${childResult.signal})` : ''} during ${lastRendererStage}.`
            );
        }
        if (completedPageCount === null || renderedPages.length !== completedPageCount) {
            throw new Error(
                `PDF renderer completed ${renderedPages.length} pages, expected ${completedPageCount ?? 'unknown'}.`
            );
        }

        for (const page of renderedPages) {
            const image = await fs.readFile(path.join(outputDirectory, `page-${page.pageNumber}.webp`));
            await onPage(page.pageNumber, image);
        }
        return completedPageCount;
    } finally {
        await fs.rm(tempDirectory, { recursive: true, force: true });
    }
}

app.post('/api/author/presign-book-upload', async (req, res) => {
    try {
        const authorization = req.headers.authorization || '';
        const accessToken = authorization.match(/^Bearer\s+(.+)$/i)?.[1];
        if (!accessToken) return res.status(401).json({ error: 'Sign in to upload a book.' });

        const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(accessToken);
        if (authError || !user) return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });

        const { workId, fileName, fileType, fileSize } = req.body || {};
        if (typeof workId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(workId)) {
            return res.status(400).json({ error: 'A valid work ID is required.' });
        }
        if (!Number.isSafeInteger(fileSize) || fileSize <= R2_UPLOAD_THRESHOLD_BYTES || fileSize > MAX_BOOK_UPLOAD_BYTES) {
            return res.status(400).json({ error: 'R2 uploads must be larger than 45 MB and no larger than 150 MiB.' });
        }
        const extension = String(fileType || '').toLowerCase();
        if (!['pdf', 'docx'].includes(extension) || typeof fileName !== 'string' || !fileName.trim()) {
            return res.status(400).json({ error: 'Choose a PDF or DOCX file.' });
        }

        const { data: work, error: workError } = await supabaseAdmin
            .from('works')
            .select('id, category')
            .eq('id', workId)
            .eq('author_id', user.id)
            .maybeSingle();
        if (workError) throw workError;
        if (!work) return res.status(404).json({ error: 'The work could not be found for this author.' });
        if (!SUPPORTED_DOCUMENT_CATEGORIES.includes(work.category) ||
            (work.category === 'comic' && extension !== 'pdf')) {
            return res.status(400).json({ error: 'The source file type or book category is not supported.' });
        }

        const contentType = extension === 'pdf'
            ? 'application/pdf'
            : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
        const safeFileName = fileName.replace(/[^\w.-]+/g, '_') || `source.${extension}`;
        const objectKey = `${user.id}/${work.id}/${Date.now()}_${crypto.randomUUID()}_${safeFileName}`;
        const { bucket, client } = getR2Config();
        const uploadUrl = await getSignedUrl(client, new PutObjectCommand({
            Bucket: bucket,
            Key: objectKey,
            ContentType: contentType,
            ContentLength: fileSize
        }), { expiresIn: 600 });
        const { error: metadataError } = await supabaseAdmin
            .from('works')
            .update({
                source_file_path: objectKey,
                source_file_type: extension,
                source_file_provider: 'r2'
            })
            .eq('id', work.id)
            .eq('author_id', user.id);
        if (metadataError) throw metadataError;
        return res.json({
            uploadUrl,
            objectKey,
            provider: 'r2',
            contentType,
            expiresIn: 600
        });
    } catch (error) {
        console.error('Could not create R2 upload URL:', error?.stack || error);
        return res.status(error.status || 500).json({ error: error.message || 'Could not prepare the book upload.' });
    }
});

app.get('/api/works/:workId/source-download', async (req, res) => {
    try {
        const authorization = req.headers.authorization || '';
        const accessToken = authorization.match(/^Bearer\s+(.+)$/i)?.[1];
        if (!accessToken) return res.status(401).json({ error: 'Sign in to download this book.' });

        const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(accessToken);
        if (authError || !user) return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });

        const { workId } = req.params;
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(workId)) {
            return res.status(400).json({ error: 'A valid work ID is required.' });
        }
        const { data: work, error: workError } = await supabaseAdmin
            .from('works')
            .select('id, author_id, title, access_type, source_file_path, source_file_type, source_file_provider')
            .eq('id', workId)
            .maybeSingle();
        if (workError) throw workError;
        if (!work || !work.source_file_path) return res.status(404).json({ error: 'The original source file is unavailable.' });

        let hasAccess = work.author_id === user.id;
        if (!hasAccess && work.access_type === 'purchase') {
            const { data: purchase, error: purchaseError } = await supabaseAdmin
                .from('user_purchases')
                .select('corpus_id')
                .eq('corpus_id', work.id)
                .eq('user_id', user.id)
                .maybeSingle();
            if (purchaseError) throw purchaseError;
            hasAccess = Boolean(purchase);
        } else if (!hasAccess && work.access_type === 'subscription') {
            const { data: profile, error: profileError } = await supabaseAdmin
                .from('profiles')
                .select('is_subscribed')
                .eq('id', user.id)
                .maybeSingle();
            if (profileError) throw profileError;
            hasAccess = profile?.is_subscribed === true;
        } else if (!hasAccess && work.access_type !== 'purchase' && work.access_type !== 'subscription') {
            hasAccess = true;
        }
        if (!hasAccess) return res.status(403).json({ error: 'You do not have access to this book.' });

        const provider = work.source_file_provider || 'supabase';
        let downloadUrl;
        if (provider === 'r2') {
            if (!work.source_file_path.startsWith(`${work.author_id}/${work.id}/`)) {
                throw new Error('The saved R2 source key is outside this author’s work folder.');
            }
            const { bucket, client } = getR2Config();
            const extension = ['pdf', 'docx'].includes(work.source_file_type) ? work.source_file_type : 'pdf';
            const fileName = `${String(work.title || 'book').replace(/[^\w.-]+/g, '_')}.${extension}`;
            downloadUrl = await getSignedUrl(client, new GetObjectCommand({
                Bucket: bucket,
                Key: work.source_file_path,
                ResponseContentDisposition: `attachment; filename="${fileName}"`
            }), { expiresIn: 300 });
        } else if (provider === 'supabase') {
            const { data, error } = await supabaseAdmin.storage
                .from('book-uploads')
                .createSignedUrl(work.source_file_path, 300, { download: true });
            if (error) throw error;
            downloadUrl = data.signedUrl;
        } else {
            throw new Error('The saved source provider is not supported.');
        }
        res.set('Cache-Control', 'no-store');
        return res.json({ downloadUrl, expiresIn: 300 });
    } catch (error) {
        console.error('Could not create authorized source download URL:', error?.stack || error);
        return res.status(error.status || 500).json({ error: error.message || 'Could not prepare the book download.' });
    }
});

app.get('/api/works/:workId/comic-pdf-view', async (req, res) => {
    try {
        const authorization = req.headers.authorization || '';
        const accessToken = authorization.match(/^Bearer\s+(.+)$/i)?.[1];
        if (!accessToken) return res.status(401).json({ error: 'Sign in to view this comic.' });

        const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(accessToken);
        if (authError || !user) return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });

        const { workId } = req.params;
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(workId)) {
            return res.status(400).json({ error: 'A valid work ID is required.' });
        }
        const { data: work, error: workError } = await supabaseAdmin
            .from('works')
            .select('id, author_id, title, access_type, category, source_file_path, source_file_type, source_file_provider')
            .eq('id', workId)
            .maybeSingle();
        if (workError) throw workError;
        if (!work || work.category !== 'comic' ||
            work.source_file_provider !== 'r2' || work.source_file_type !== 'pdf' ||
            !work.source_file_path) {
            return res.status(404).json({ error: 'The R2 comic PDF is unavailable.' });
        }

        let hasAccess = work.author_id === user.id;
        if (!hasAccess && work.access_type === 'purchase') {
            const { data: purchase, error: purchaseError } = await supabaseAdmin
                .from('user_purchases')
                .select('corpus_id')
                .eq('corpus_id', work.id)
                .eq('user_id', user.id)
                .maybeSingle();
            if (purchaseError) throw purchaseError;
            hasAccess = Boolean(purchase);
        } else if (!hasAccess && work.access_type === 'subscription') {
            const { data: profile, error: profileError } = await supabaseAdmin
                .from('profiles')
                .select('is_subscribed')
                .eq('id', user.id)
                .maybeSingle();
            if (profileError) throw profileError;
            hasAccess = profile?.is_subscribed === true;
        } else if (!hasAccess && work.access_type !== 'purchase' && work.access_type !== 'subscription') {
            hasAccess = true;
        }
        if (!hasAccess) return res.status(403).json({ error: 'You do not have access to this comic.' });
        if (!work.source_file_path.startsWith(`${work.author_id}/${work.id}/`)) {
            throw new Error('The saved R2 source key is outside this author’s work folder.');
        }

        const object = await headR2Object(work.source_file_path);
        const objectSize = Number(object.ContentLength);
        if (objectSize > MAX_BOOK_UPLOAD_BYTES) {
            return res.status(413).json({ error: 'The source file exceeds the 150 MiB limit.' });
        }
        if (!Number.isSafeInteger(objectSize) || objectSize <= R2_UPLOAD_THRESHOLD_BYTES) {
            return res.status(400).json({ error: 'The R2 comic PDF must be larger than 45 MiB.' });
        }

        const { bucket, client } = getR2Config();
        const fileName = `${String(work.title || 'comic').replace(/[^\w.-]+/g, '_')}.pdf`;
        const viewUrl = await getSignedUrl(client, new GetObjectCommand({
            Bucket: bucket,
            Key: work.source_file_path,
            ResponseContentDisposition: `inline; filename="${fileName}"`,
            ResponseContentType: 'application/pdf'
        }), { expiresIn: 20 * 60 });
        res.set('Cache-Control', 'no-store');
        return res.json({ viewUrl, expiresIn: 20 * 60 });
    } catch (error) {
        console.error('Could not create authorized R2 comic view URL:', error?.stack || error);
        return res.status(error.status || 500).json({ error: error.message || 'Could not prepare the comic PDF.' });
    }
});

app.post('/api/import-book', async (req, res) => {
    const requestId = crypto.randomUUID();
    let uploadedPagePaths = [];
    let workId;
    let importStep = 'request validation';
    let comicRowsInsertStarted = false;
    console.log(`[import:${requestId}] /api/import-book request received`, {
        method: req.method,
        contentLength: req.get('content-length') || null,
        contentType: req.get('content-type') || null
    });
    try {
        importStep = 'author authentication';
        console.log(`[import:${requestId}] Stage started: ${importStep}`);
        const authorization = req.headers.authorization || '';
        const accessToken = authorization.match(/^Bearer\s+(.+)$/i)?.[1];
        if (!accessToken) {
            return res.status(401).json({ error: 'Sign in to import a book.' });
        }

        const { data: { user }, error: authError } = await runImportSupabaseOperation(
            requestId,
            'Supabase auth user lookup',
            () => supabaseAdmin.auth.getUser(accessToken)
        );
        if (authError || !user) {
            return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
        }

        const {
            workId: requestedWorkId,
            sourceFilePath,
            sourceFileType,
            sourceFileProvider,
            sourceFileName,
            sourceFileMimeType,
            sourceFileSize
        } = req.body || {};
        workId = requestedWorkId;
        if (!workId) return res.status(400).json({ error: 'A work ID is required.' });
        console.log(`[import:${requestId}] Client source file metadata`, {
            originalname: sourceFileName || sourceFilePath?.split('/').pop() || null,
            mimetype: sourceFileMimeType || null,
            size: Number.isFinite(Number(sourceFileSize)) ? Number(sourceFileSize) : null,
            fileType: sourceFileType || null,
            sourceFilePath,
            workId
        });

        importStep = 'work lookup';
        console.log(`[import:${requestId}] Stage started: ${importStep}`);
        const { data: work, error: workError } = await runImportSupabaseOperation(
            requestId,
            'works lookup',
            () => supabaseAdmin
                .from('works')
                .select('id, author_id, title, category')
                .eq('id', workId)
                .eq('author_id', user.id)
                .single()
        );

        if (workError || !work) {
            console.error('Document import work lookup failed:', workError);
            return res.status(404).json({ error: 'The work could not be found for this author.' });
        }

        const fileType = String(sourceFileType || '').toLowerCase();
        const fileProvider = String(sourceFileProvider || 'supabase').toLowerCase();
        console.log(`[import:${requestId}] Work category and file type`, {
            category: work.category,
            fileType
        });
        if (!['pdf', 'docx'].includes(fileType) ||
            !['supabase', 'r2'].includes(fileProvider) ||
            !SUPPORTED_DOCUMENT_CATEGORIES.includes(work.category) ||
            (work.category === 'comic' && fileType !== 'pdf')) {
            return res.status(400).json({ error: 'The source file type or book category is not supported.' });
        }

        const expectedPathPrefix = `${user.id}/${work.id}/`;
        if (typeof sourceFilePath !== 'string' ||
            !sourceFilePath.startsWith(expectedPathPrefix) ||
            sourceFilePath.split('/').some(part => part === '..')) {
            return res.status(400).json({ error: 'The source file path is invalid.' });
        }

        const tableName = work.category === 'comic' ? 'comic_pages' : 'chapters';
        importStep = 'existing content lookup';
        console.log(`[import:${requestId}] Stage started: ${importStep}`);
        const { data: existingRows, error: existingError } = await runImportSupabaseOperation(
            requestId,
            `${tableName} existing content lookup`,
            () => supabaseAdmin
                .from(tableName)
                .select('id')
                .eq(work.category === 'comic' ? 'book_id' : 'work_id', work.id)
                .limit(1)
        );

        if (existingError) {
            console.error(`Existing ${tableName} lookup failed:`, existingError);
            return res.status(500).json({ error: 'Could not check the existing book content.' });
        }
        if (existingRows?.length) {
            return res.status(409).json({ error: 'This work already has content. Import requires an empty work.' });
        }

        let r2HeadObject;
        if (fileProvider === 'r2') {
            if (Number(sourceFileSize) <= R2_UPLOAD_THRESHOLD_BYTES) {
                return res.status(400).json({ error: 'R2 is reserved for source files larger than 45 MB.' });
            }
            if (!Number.isSafeInteger(sourceFileSize) || sourceFileSize > MAX_BOOK_UPLOAD_BYTES) {
                return res.status(413).json({ error: 'The source file exceeds the 150 MiB limit.' });
            }
            importStep = 'R2 source file finalize check';
            r2HeadObject = await headR2Object(sourceFilePath);
            const uploadedObjectSize = Number(r2HeadObject.ContentLength);
            if (uploadedObjectSize > MAX_BOOK_UPLOAD_BYTES) {
                return res.status(413).json({ error: 'The source file exceeds the 150 MiB limit.' });
            }
            if (!Number.isSafeInteger(uploadedObjectSize) ||
                uploadedObjectSize !== sourceFileSize ||
                uploadedObjectSize <= R2_UPLOAD_THRESHOLD_BYTES) {
                return res.status(400).json({ error: 'The R2 upload is missing, incomplete, or does not match the selected file size.' });
            }

            if (work.category === 'comic') {
                importStep = 'source metadata update';
                const { error: sourceUpdateError } = await runImportSupabaseOperation(
                    requestId,
                    'works source metadata update',
                    () => supabaseAdmin
                        .from('works')
                        .update({
                            source_file_path: sourceFilePath,
                            source_file_type: fileType,
                            source_file_provider: 'r2'
                        })
                        .eq('id', work.id)
                        .eq('author_id', user.id)
                );
                if (sourceUpdateError) {
                    console.error('Could not save uploaded source file metadata:', sourceUpdateError);
                    return res.status(500).json({ error: 'Could not save the source file details.' });
                }
                console.log(`[import:${requestId}] Large R2 comic PDF finalized without server-side rendering`, {
                    sourceFilePath,
                    bytes: uploadedObjectSize
                });
                return res.status(200).json({ success: true, readerMode: 'source-pdf' });
            }
        }

        let buffer;
        let sourceContentType;
        if (fileProvider === 'r2') {
            importStep = 'R2 source file download';
            console.log(`[import:${requestId}] Stage started: ${importStep}`, { sourceFilePath });
            const sourceObject = await readR2Object(sourceFilePath);
            buffer = sourceObject.buffer;
            sourceContentType = sourceObject.contentType;
            if (buffer.length !== Number(r2HeadObject.ContentLength)) {
                return res.status(400).json({ error: 'The R2 source file changed while it was being finalized. Please retry the import.' });
            }
            if (buffer.length <= R2_UPLOAD_THRESHOLD_BYTES) {
                return res.status(400).json({ error: 'The R2 source file must be larger than 45 MB.' });
            }
        } else {
            importStep = 'source file download';
            console.log(`[import:${requestId}] Stage started: ${importStep} from book-uploads`, {
                sourceFilePath
            });
            const { data: sourceFile, error: downloadError } = await runImportSupabaseOperation(
                requestId,
                'book-uploads storage download',
                () => supabaseAdmin.storage
                    .from('book-uploads')
                    .download(sourceFilePath)
            );
            if (downloadError || !sourceFile) {
                console.error('Private source file download failed:', downloadError);
                return res.status(500).json({ error: 'Could not read the uploaded source file.' });
            }
            if (sourceFile.size > MAX_SMALL_BOOK_UPLOAD_BYTES) {
                return res.status(413).json({ error: 'The source file exceeds the 50 MB limit.' });
            }
            buffer = Buffer.from(await sourceFile.arrayBuffer());
            sourceContentType = sourceFile.type || null;
        }
        console.log(`[import:${requestId}] book-uploads source download finished`, {
            bytes: buffer.length,
            reportedBytes: Number.isFinite(Number(sourceFileSize)) ? Number(sourceFileSize) : null,
            originalname: sourceFileName || sourceFilePath.split('/').pop(),
            mimetype: sourceFileMimeType || sourceContentType || null,
            provider: fileProvider
        });
        if (fileProvider === 'supabase' && buffer.length > MAX_SMALL_BOOK_UPLOAD_BYTES) {
            return res.status(413).json({ error: 'The source file exceeds the 50 MB limit.' });
        }
        if (buffer.length > MAX_BOOK_UPLOAD_BYTES) {
            return res.status(413).json({ error: 'The source file exceeds the 150 MiB limit.' });
        }

        if (fileType === 'pdf' && buffer.subarray(0, 5).toString() !== '%PDF-') {
            return res.status(400).json({ error: 'The uploaded file is not a valid PDF.' });
        }
        if (fileType === 'docx' && buffer.subarray(0, 2).toString() !== 'PK') {
            return res.status(400).json({ error: 'The uploaded file is not a valid DOCX document.' });
        }

        importStep = 'source metadata update';
        console.log(`[import:${requestId}] Stage started: ${importStep}`);
        const { error: sourceUpdateError } = await runImportSupabaseOperation(
            requestId,
            'works source metadata update',
            () => supabaseAdmin
                .from('works')
                .update({
                    source_file_path: sourceFilePath,
                    source_file_type: fileType,
                    source_file_provider: fileProvider
                })
                .eq('id', work.id)
                .eq('author_id', user.id)
                .select('id, source_file_path, source_file_type')
        );
        if (sourceUpdateError) {
            console.error('Could not save uploaded source file metadata:', sourceUpdateError);
            return res.status(500).json({ error: 'Could not save the source file details.' });
        }

        if (work.category !== 'comic') {
            importStep = `${fileType} text extraction`;
            console.log(`[import:${requestId}] Stage started: ${importStep}`);
            const sections = await extractDocumentSections(buffer, fileType, work.category);
            console.log(`[import:${requestId}] Text extraction finished`, { sectionCount: sections.length });
            if (!sections.length) {
                return res.status(422).json({ error: 'No readable text was found in the document.' });
            }

            const chapterRows = sections.map((section, index) => ({
                work_id: work.id,
                chapter_number: index + 1,
                title: section.title,
                content: section.content
            }));

            importStep = 'chapter database insert';
            console.log(`[import:${requestId}] Stage started: ${importStep}`, { rowCount: chapterRows.length });
            const insertError = await insertRowsInBatches('chapters', chapterRows, requestId);
            if (insertError) {
                logImportSupabaseError(requestId, 'chapters insert', insertError);
                const { error: cleanupError } = await runImportSupabaseOperation(
                    requestId,
                    'chapters partial-row cleanup',
                    () => supabaseAdmin
                        .from('chapters')
                        .delete()
                        .eq('work_id', work.id)
                );
                if (cleanupError) logImportSupabaseError(requestId, 'chapters partial-row cleanup', cleanupError);
                return res.status(500).json({ error: 'Could not save extracted chapters.' });
            }

            console.log(`[import:${requestId}] Import completed successfully`, { chapterCount: chapterRows.length });
            return res.status(200).json({ success: true, chapterCount: chapterRows.length });
        }

        importStep = 'comic PDF page counting';
        console.log(`[import:${requestId}] Stage started: ${importStep}`);
        const { pageCount } = await extractDocumentSections(buffer, fileType, work.category);
        console.log(`[import:${requestId}] Comic PDF page counting finished`, { pageCount });
        if (!pageCount) {
            return res.status(422).json({ error: 'No pages were found in the comic PDF.' });
        }

        const comicPageRows = [];
        importStep = 'comic PDF rendering initialization';
        console.log(`[import:${requestId}] PDF page rendering started`);
        await renderComicPdfPages(buffer, async (pageNumber, webp) => {
            console.log(`[import:${requestId}] PDF page rendered`, {
                pageNumber,
                webpBytes: webp.length
            });
            importStep = `comic page ${pageNumber} storage upload`;
            const pagePath = `${work.id}/page-${pageNumber}.webp`;
            console.log(`[import:${requestId}] comic-pages storage upload started`, {
                pageNumber,
                pagePath,
                bytes: webp.length,
                contentType: 'image/webp'
            });
            const { error: uploadError } = await runImportSupabaseOperation(
                requestId,
                `comic-pages storage upload page ${pageNumber}`,
                () => supabaseAdmin.storage
                    .from('comic-pages')
                    .upload(pagePath, webp, {
                        contentType: 'image/webp',
                        upsert: true
                    })
            );
            if (uploadError) throw new Error(`Could not upload comic page ${pageNumber}: ${uploadError.message}`);
            uploadedPagePaths.push(pagePath);

            const { data: publicUrlData } = await runImportSupabaseOperation(
                requestId,
                `comic-pages public URL lookup page ${pageNumber}`,
                () => Promise.resolve(supabaseAdmin.storage
                    .from('comic-pages')
                    .getPublicUrl(pagePath))
            );
            comicPageRows.push({
                book_id: work.id,
                chapter_number: 1,
                page_number: pageNumber,
                image_url: publicUrlData.publicUrl,
                created_at: new Date().toISOString()
            });
        }, pageNumber => {
            importStep = `comic PDF page ${pageNumber} rendering`;
            console.log(`[import:${requestId}] PDF page rendering started`, { pageNumber });
        }, (stage, details = {}) => {
            importStep = details.pageNumber
                ? `comic PDF page ${details.pageNumber}: ${stage}`
                : `comic PDF rendering: ${stage}`;
            console.log(`[import:${requestId}] ${stage}`, details);
        }, requestId);
        console.log(`[import:${requestId}] PDF page rendering finished`, {
            renderedPages: comicPageRows.length,
            expectedPages: pageCount
        });
        if (comicPageRows.length !== pageCount) {
            throw new Error(`Rendered ${comicPageRows.length} comic pages but the PDF contains ${pageCount} pages.`);
        }

        importStep = 'comic page database insert';
        comicRowsInsertStarted = true;
        console.log(`[import:${requestId}] Stage started: ${importStep}`, {
            rowCount: comicPageRows.length,
            firstRow: comicPageRows[0] || null,
            lastRow: comicPageRows[comicPageRows.length - 1] || null
        });
        const insertError = await insertRowsInBatches('comic_pages', comicPageRows, requestId);
        if (insertError) {
            logImportSupabaseError(requestId, 'comic_pages insert', insertError);
            const { error: pageCleanupError } = await runImportSupabaseOperation(
                requestId,
                'comic_pages partial-row cleanup',
                () => supabaseAdmin
                    .from('comic_pages')
                    .delete()
                    .eq('book_id', work.id)
            );
            if (pageCleanupError) {
                logImportSupabaseError(requestId, 'comic_pages partial-row cleanup', pageCleanupError);
            }
            const { error: cleanupError } = await runImportSupabaseOperation(
                requestId,
                'comic-pages storage cleanup after insert failure',
                () => supabaseAdmin.storage
                    .from('comic-pages')
                    .remove(uploadedPagePaths)
            );
            if (cleanupError) {
                logImportSupabaseError(requestId, 'comic-pages storage cleanup after insert failure', cleanupError);
            }
            return res.status(500).json({ error: 'Could not save extracted comic pages.' });
        }

        console.log(`[import:${requestId}] Comic import completed successfully`, {
            pageCount: comicPageRows.length
        });
        return res.status(200).json({ success: true, pageCount: comicPageRows.length });
    } catch (err) {
        console.error(
            `[import:${requestId}] Document import failed during ${importStep} for work ${workId || 'unknown'}`,
            {
                message: err?.message,
                details: err?.details,
                hint: err?.hint,
                code: err?.code,
                stack: err?.stack,
                error: err
            }
        );
        if (comicRowsInsertStarted && workId) {
            try {
                const { error: rowCleanupError } = await runImportSupabaseOperation(
                    requestId,
                    'comic_pages partial-row cleanup after exception',
                    () => supabaseAdmin
                        .from('comic_pages')
                        .delete()
                        .eq('book_id', workId)
                );
                if (rowCleanupError) {
                    logImportSupabaseError(requestId, 'comic_pages partial-row cleanup after exception', rowCleanupError);
                }
            } catch (rowCleanupError) {
                console.error('Failed to clean up partial imported comic page rows:', rowCleanupError?.stack || rowCleanupError);
            }
        }
        if (uploadedPagePaths.length) {
            try {
                const { error: cleanupError } = await runImportSupabaseOperation(
                    requestId,
                    'comic-pages storage cleanup after exception',
                    () => supabaseAdmin.storage
                        .from('comic-pages')
                        .remove(uploadedPagePaths)
                );
                if (cleanupError) {
                    logImportSupabaseError(requestId, 'comic-pages storage cleanup after exception', cleanupError);
                }
            } catch (cleanupError) {
                console.error('Failed to clean up partial comic page uploads:', cleanupError?.stack || cleanupError);
            }
        }
        if (res.headersSent) {
            return res.end();
        }
        const statusCode = Number.isInteger(err.status) && err.status >= 400 && err.status < 600
            ? err.status
            : 500;
        return res.status(statusCode).json({
            error: err.message || 'Document import failed.',
            step: importStep
        });
    }
});

app.post('/api/create-subaccount', async (req, res) => {
    try {
        const { userId, businessName, settlementBank, bankName, accountNumber } = req.body;
        const resolvedBankName =
            (bankName && bankName !== settlementBank ? bankName : null) ||
            BANK_CODE_TO_NAME[String(settlementBank)] ||
            settlementBank;
        if (!userId || !settlementBank || !accountNumber) {
            return res.status(400).json({ error: 'Missing required bank or user details.' });
        }
        if (!await requestMatchesUser(req, userId)) {
            return res.status(401).json({ error: 'Sign in as the payout account owner to continue.' });
        }

        const paystackResponse = await fetch('https://api.paystack.co/subaccount', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                business_name: businessName || 'GleanWord Author',
                settlement_bank: settlementBank,
                account_number: accountNumber,
                percentage_charge: 20
            }),
        });

        const paystackData = await paystackResponse.json();

        if (!paystackData.status) {
            return res.status(400).json({
                error: paystackData.message || 'Failed to create Paystack subaccount.'
            });
        }

        const subaccountCode = paystackData.data.subaccount_code;

        const { error: dbError } = await supabaseAdmin
            .from('profiles')
            .update({
                payout_region: 'nigeria',
                paystack_subaccount_code: subaccountCode,
                account_number: accountNumber,
                bank_name: resolvedBankName,
                payout_currency: null,
                intl_payout_details: null
            })
            .eq('id', userId);

        if (dbError) {
            console.error('Supabase profile update error:', dbError);
            return res.status(500).json({ error: 'Failed to save payout profile to database.' });
        }

        return res.status(200).json({
            success: true,
            message: 'Payout account successfully linked!',
            subaccount_code: subaccountCode
        });

    } catch (err) {
        console.error('Server error in /api/create-subaccount:', err);
        return res.status(500).json({ error: 'Internal server error.' });
    }
});

app.post('/api/register-international-payout', async (req, res) => {
    try {
        const {
            userId,
            currency,
            account_bank,
            bank_name,
            account_number,
            routing_number,
            swift_code,
            beneficiary_name,
            beneficiary_address,
            beneficiary_country,
            destination_branch_code
        } = req.body;
        const normalizedCurrency = String(currency || '').toUpperCase();
        const normalizedAccountBank = String(account_bank || '').trim();
        const normalizedBankName = String(bank_name || '').trim();
        const normalizedAccountNumber = String(account_number || '').trim();
        const normalizedRoutingNumber = String(routing_number || '').trim();
        const normalizedSwiftCode = String(swift_code || '').trim().toUpperCase();
        const normalizedBeneficiaryName = String(beneficiary_name || '').trim();
        const normalizedBeneficiaryAddress = String(beneficiary_address || '').trim();
        const normalizedBeneficiaryCountry = String(beneficiary_country || '').trim().toUpperCase();
        const normalizedDestinationBranchCode = String(destination_branch_code || '').trim();
        const payoutRequirements = INTERNATIONAL_PAYOUT_REQUIREMENTS[normalizedCurrency];
        const validSwiftCode = /^[A-Z0-9]{8}(?:[A-Z0-9]{3})?$/.test(normalizedSwiftCode);

        if (!userId || !payoutRequirements ||
            !normalizedAccountNumber || !normalizedBeneficiaryName ||
            !/^[A-Z]{2}$/.test(normalizedBeneficiaryCountry) ||
            (payoutRequirements.bankName && !normalizedBankName) ||
            (payoutRequirements.accountBank && !normalizedAccountBank) ||
            (payoutRequirements.routingNumber && !/^\d{9}$/.test(normalizedRoutingNumber)) ||
            (payoutRequirements.swiftCode && !validSwiftCode) ||
            (normalizedSwiftCode && !validSwiftCode) ||
            (payoutRequirements.address && !normalizedBeneficiaryAddress) ||
            (payoutRequirements.branchCode && !normalizedDestinationBranchCode)) {
            return res.status(400).json({ error: 'Missing or invalid international payout details.' });
        }
        if (!await requestMatchesUser(req, userId)) {
            return res.status(401).json({ error: 'Sign in as the payout account owner to continue.' });
        }

        const intlPayoutDetails = {
            account_bank: normalizedAccountBank,
            bank_name: normalizedBankName,
            account_number: normalizedAccountNumber,
            routing_number: normalizedRoutingNumber || null,
            swift_code: normalizedSwiftCode || null,
            beneficiary_name: normalizedBeneficiaryName,
            beneficiary_address: normalizedBeneficiaryAddress || null,
            beneficiary_country: normalizedBeneficiaryCountry,
            destination_branch_code: normalizedDestinationBranchCode || null,
            currency: normalizedCurrency
        };

        const { error: dbError } = await supabaseAdmin
            .from('profiles')
            .update({
                payout_region: 'international',
                payout_currency: normalizedCurrency,
                bank_name: normalizedBankName || normalizedAccountBank,
                account_number: normalizedAccountNumber,
                intl_payout_details: intlPayoutDetails,
                paystack_subaccount_code: null
            })
            .eq('id', userId);

        if (dbError) {
            console.error('Supabase international payout profile update error:', dbError);
            return res.status(500).json({ error: 'Failed to save payout profile to database.' });
        }

        return res.status(200).json({
            success: true,
            message: 'International payout account successfully linked!'
        });
    } catch (err) {
        console.error('Server error in /api/register-international-payout:', err);
        return res.status(500).json({ error: 'Failed to register international payout account.' });
    }
});

app.post('/webhook/paystack', async (req, res) => {
    try {
        const paystackSignature = req.headers['x-paystack-signature'];
        const secretKey = process.env.PAYSTACK_SECRET_KEY;
        if (!secretKey || typeof paystackSignature !== 'string') {
            return res.status(401).send('Invalid signature');
        }

        const hash = crypto.createHmac('sha512', secretKey)
            .update(JSON.stringify(req.body))
            .digest('hex');

        const expectedSignature = Buffer.from(hash, 'hex');
        const receivedSignature = Buffer.from(paystackSignature, 'hex');
        if (expectedSignature.length !== receivedSignature.length ||
            !crypto.timingSafeEqual(expectedSignature, receivedSignature)) {
            console.warn("⚠️ Unauthorized webhook signature attempt blocked.");
            return res.status(401).send('Invalid signature');
        }

        const event = req.body;

        if (event.event !== 'charge.success') return res.sendStatus(200);

        const reference = event.data?.reference;
        if (typeof reference !== 'string' || !reference.startsWith('gw_')) {
            console.warn('Ignoring a Paystack success event without a backend-generated checkout reference.');
            return res.sendStatus(200);
        }
        const transaction = await verifyPaystackTransaction(reference);
        const metadata = transaction.metadata || {};
        const customerEmail = String(transaction.customer?.email || '').trim().toLowerCase();
        if (!customerEmail || typeof metadata.user_id !== 'string' ||
            !['book', 'subscription'].includes(metadata.flow_type)) {
            console.warn(`Ignoring Paystack reference ${reference} without verified checkout metadata.`);
            return res.sendStatus(200);
        }

        const { data: { user: targetUser }, error: userError } =
            await supabaseAdmin.auth.admin.getUserById(metadata.user_id);
        if (userError || !targetUser || !targetUser.email_confirmed_at ||
            String(targetUser.email || '').trim().toLowerCase() !== customerEmail ||
            String(metadata.email || '').trim().toLowerCase() !== customerEmail) {
            console.error(`Paystack reference ${reference} does not map to a verified Supabase user.`);
            return res.status(400).send('Verified purchaser could not be confirmed');
        }

        if (String(transaction.currency || '').trim().toUpperCase() !== 'NGN' ||
            String(event.data?.currency || '').trim().toUpperCase() !==
                String(transaction.currency || '').trim().toUpperCase() ||
            Number(transaction.amount) !== Number(event.data?.amount)) {
            console.error(`Paystack reference ${reference} has inconsistent amount or currency data.`);
            return res.status(400).send('Verified transaction details do not match');
        }

        console.log(`💰 Payment confirmed via webhook for: ${customerEmail}`);
        const amountPaid = Number(transaction.amount) / 100;

        if (metadata.flow_type === 'book') {
                const corpusId = metadata.work_id || metadata.corpus_id;
                if (typeof corpusId !== 'string' || !corpusId) {
                    console.error(`Paystack book reference ${reference} is missing its work ID.`);
                    return res.status(400).send('Book metadata is incomplete');
                }
                const { data: pricedWork, error: pricedWorkError } = await supabaseAdmin
                    .from('works')
                    .select('id, price, access_type')
                    .eq('id', corpusId)
                    .maybeSingle();
                if (pricedWorkError) throw pricedWorkError;
                if (!pricedWork || pricedWork.access_type !== 'purchase' ||
                    getPriceInKobo(pricedWork.price) !== Number(transaction.amount)) {
                    console.error(`Paystack book reference ${reference} does not match the current book price.`);
                    return res.status(400).send('Verified book amount does not match');
                }

                const { error: purchaseError } = await supabaseAdmin
                    .from('user_purchases')
                    .upsert([{
                        user_id: targetUser.id,
                        corpus_id: corpusId,
                        paystack_reference: reference,
                        amount: amountPaid,
                        user_email: customerEmail
                    }], { onConflict: 'paystack_reference' });

                if (purchaseError) {
                    console.error("❌ Failed to log book purchase:", purchaseError);
                    return res.status(500).send('Book purchase logging failed');
                }

                console.log(`📚 Success! Book ${corpusId} unlocked for user ${targetUser.id}`);

                const { data: work, error: workError } = await supabaseAdmin
                    .from('works')
                    .select('author_id')
                    .eq('id', corpusId)
                    .maybeSingle();

                if (workError || !work) {
                    console.error('Failed to find the purchased book author:', workError || 'Book not found.');
                    return res.status(500).send('Book author lookup failed');
                }

                const { data: authorProfile, error: profileError } = await supabaseAdmin
                    .from('profiles')
                    .select('payout_region, payout_currency, intl_payout_details')
                    .eq('id', work.author_id)
                    .maybeSingle();

                if (profileError) {
                    console.error('Failed to load author payout profile:', profileError);
                    return res.status(500).send('Author payout profile lookup failed');
                }

                const payoutCurrency = String(authorProfile?.payout_currency || '').trim().toUpperCase();
                const hasInternationalPayout = Boolean(authorProfile?.intl_payout_details) &&
                    (authorProfile.payout_region === 'international' ||
                        (payoutCurrency && payoutCurrency !== 'NGN'));
                if (hasInternationalPayout) {
                    const beneficiary = authorProfile.intl_payout_details;
                    if (!beneficiary || !payoutCurrency) {
                        console.error(`International payout profile is incomplete for author ${work.author_id}.`);
                        return res.status(500).send('International author payout profile is incomplete');
                    }

                    if (!process.env.FLW_SECRET_KEY) {
                        console.error('Flutterwave payout configuration is missing.');
                        return res.status(500).send('Flutterwave payouts are not configured');
                    }

                    const sender = process.env.FLW_SENDER_NAME?.trim();
                    const senderCountry = process.env.FLW_SENDER_COUNTRY?.trim().toUpperCase();
                    if (!sender || !/^[A-Z]{2}$/.test(senderCountry || '')) {
                        console.error('Flutterwave sender metadata configuration is missing or invalid.');
                        return res.status(500).send('Flutterwave sender metadata is not configured');
                    }

                    if (String(event.data.currency || '').trim().toUpperCase() !== 'NGN') {
                        console.error(`Cannot calculate NGN royalty from Paystack currency ${event.data.currency || 'missing'}.`);
                        return res.status(500).send('Paystack purchase currency must be NGN for international payouts');
                    }

                    const ngnRoyaltyAmount = Number((amountPaid * 0.8).toFixed(2));
                    if (!Number.isFinite(ngnRoyaltyAmount) || ngnRoyaltyAmount <= 0) {
                        console.error(`Invalid Flutterwave royalty amount for Paystack reference ${reference}.`);
                        return res.status(500).send('Invalid author royalty amount');
                    }

                    const convertedRoyaltyAmount = payoutCurrency === 'NGN'
                        ? ngnRoyaltyAmount
                        : await getFlutterwaveConvertedAmount(ngnRoyaltyAmount, payoutCurrency);
                    if (!Number.isFinite(convertedRoyaltyAmount) || convertedRoyaltyAmount <= 0) {
                        console.error(`Invalid converted royalty amount for Paystack reference ${reference}.`);
                        return res.status(500).send('Invalid converted author royalty amount');
                    }

                    const callbackUrl = getFlutterwaveCallbackUrl();
                    const transferDetails = {
                        ...(beneficiary.account_bank ? { account_bank: beneficiary.account_bank } : {}),
                        account_number: beneficiary.account_number,
                        amount: convertedRoyaltyAmount,
                        currency: payoutCurrency,
                        debit_currency: 'NGN',
                        narration: `GleanWord author royalty for ${corpusId}`,
                        reference: createFlutterwaveReference(reference),
                        beneficiary_name: beneficiary.beneficiary_name,
                        ...(callbackUrl ? { callback_url: callbackUrl } : {}),
                        ...(beneficiary.beneficiary_address ? { beneficiary_address: beneficiary.beneficiary_address } : {}),
                        ...(beneficiary.beneficiary_country ? { beneficiary_country: beneficiary.beneficiary_country } : {}),
                        ...(beneficiary.routing_number ? { routing_number: beneficiary.routing_number } : {}),
                        ...(beneficiary.swift_code ? { swift_code: beneficiary.swift_code } : {}),
                        ...(beneficiary.destination_branch_code
                            ? { destination_branch_code: beneficiary.destination_branch_code }
                            : {}),
                        meta: [
                            { metaname: 'beneficiary_name', metavalue: beneficiary.beneficiary_name },
                            ...(beneficiary.bank_name
                                ? [{ metaname: 'bank_name', metavalue: beneficiary.bank_name }]
                                : []),
                            ...(beneficiary.beneficiary_country
                                ? [{ metaname: 'beneficiary_country', metavalue: beneficiary.beneficiary_country }]
                                : []),
                            ...(beneficiary.beneficiary_address
                                ? [{ metaname: 'beneficiary_address', metavalue: beneficiary.beneficiary_address }]
                                : []),
                            ...(beneficiary.routing_number
                                ? [{ metaname: 'routing_number', metavalue: beneficiary.routing_number }]
                                : []),
                            ...(beneficiary.swift_code
                                ? [{ metaname: 'swift_code', metavalue: beneficiary.swift_code }]
                                : []),
                            { metaname: 'sender', metavalue: sender },
                            { metaname: 'sender_country', metavalue: senderCountry }
                        ]
                    };

                    const { data: royaltyRecord, error: royaltyInsertError } = await supabaseAdmin
                        .from('author_royalties')
                        .insert({
                            author_id: work.author_id,
                            corpus_id: corpusId,
                            paystack_reference: reference,
                            flutterwave_transfer_id: null,
                            flutterwave_reference: transferDetails.reference,
                            amount: convertedRoyaltyAmount,
                            currency: payoutCurrency,
                            status: 'PENDING'
                        })
                        .select('id')
                        .single();

                    if (royaltyInsertError || !royaltyRecord) {
                        if (royaltyInsertError?.code === '23505') {
                            const { data: existingRoyalty, error: existingRoyaltyError } = await supabaseAdmin
                                .from('author_royalties')
                                .select('id, status')
                                .eq('paystack_reference', reference)
                                .maybeSingle();

                            if (existingRoyaltyError) {
                                console.error('Failed to check existing author royalty transfer:', existingRoyaltyError);
                                return res.status(500).send('Author royalty transfer lookup failed');
                            }
                            if (existingRoyalty) {
                                console.log(`Skipping duplicate royalty processing for Paystack reference ${reference}.`);
                                return res.sendStatus(200);
                            }
                        }

                        console.error('Failed to create pending author royalty transfer:', royaltyInsertError);
                        return res.status(500).send('Author royalty transfer logging failed');
                    }

                    const transferResponse = await createFlutterwaveTransfer(transferDetails);
                    const transferId = transferResponse.data?.id;
                    if (transferId != null) {
                        const { error: royaltyUpdateError } = await supabaseAdmin
                            .from('author_royalties')
                            .update({ flutterwave_transfer_id: String(transferId) })
                            .eq('id', royaltyRecord.id);

                        if (royaltyUpdateError) {
                            console.error('Failed to save Flutterwave transfer ID:', royaltyUpdateError);
                            return res.status(500).send('Author royalty transfer update failed');
                        }
                    }

                    console.log(
                        `Flutterwave royalty transfer ${transferId || 'created'} for author ${work.author_id}, reference ${reference}.`
                    );
                }
            }

            else if (metadata.flow_type === 'subscription') {
                const { data: plan, error: planError } = await supabaseAdmin
                    .from('subscription_plans')
                    .select('id, amount_ngn, active, paystack_plan_code')
                    .eq('id', metadata.plan_id)
                    .maybeSingle();
                if (planError) throw planError;
                const verifiedPlan = transaction.plan ?? event.data?.plan;
                const verifiedPlanCode = typeof verifiedPlan === 'string'
                    ? verifiedPlan
                    : verifiedPlan?.plan_code;
                if (!plan || plan.active !== true ||
                    getPriceInKobo(plan.amount_ngn) !== Number(transaction.amount) ||
                    plan.paystack_plan_code !== verifiedPlanCode) {
                    console.error(`Paystack subscription reference ${reference} does not match its Supabase plan.`);
                    return res.status(400).send('Verified subscription amount does not match');
                }
                const { error: updateError } = await supabaseAdmin
                    .from('profiles')
                    .update({ is_subscribed: true })
                    .eq('id', targetUser.id);

                if (updateError) {
                    console.error("❌ Failed to update profile subscription:", updateError);
                    return res.status(500).send('Profile update failed');
                }

                console.log(`⭐ Success! User ${targetUser.id} (${customerEmail}) upgraded to Premium subscription.`);
            }
        return res.sendStatus(200);
    } catch (err) {
        console.error("Webhook processing error:", err);
        res.status(500).send('Server error');
    }
});

app.post('/api/flutterwave-webhook', async (req, res) => {
    const signature = req.headers['verif-hash'];
    const secretHash = process.env.FLW_SECRET_HASH;

    if (!secretHash || signature !== secretHash) {
        return res.status(401).end();
    }

    const event = req.body;
    if (event?.event !== 'transfer.completed') {
        return res.status(200).end();
    }

    const { id, reference, status, complete_message: completeMessage } = event.data || {};
    if (!['SUCCESSFUL', 'FAILED'].includes(status)) {
        console.warn('Ignoring Flutterwave transfer.completed event with an unsupported status.');
        return res.sendStatus(200);
    }

    try {
        let royalty;

        if (id != null) {
            const { data, error } = await supabaseAdmin
                .from('author_royalties')
                .select('id, status')
                .eq('flutterwave_transfer_id', String(id))
                .maybeSingle();

            if (error) throw error;
            royalty = data;
        }

        if (!royalty && reference) {
            const { data, error } = await supabaseAdmin
                .from('author_royalties')
                .select('id, status')
                .eq('flutterwave_reference', reference)
                .maybeSingle();

            if (error) throw error;
            royalty = data;
        }

        if (!royalty) {
            console.warn(`No author royalty record found for Flutterwave transfer ${id || reference || 'without an ID or reference'}.`);
            return res.sendStatus(200);
        }

        if (['SUCCESSFUL', 'FAILED'].includes(royalty.status)) {
            return res.sendStatus(200);
        }

        const updates = {
            status,
            failure_reason: status === 'FAILED'
                ? (typeof completeMessage === 'string' && completeMessage
                    ? completeMessage
                    : 'Flutterwave transfer failed')
                : null,
            updated_at: new Date().toISOString()
        };
        const { data, error } = await supabaseAdmin
            .from('author_royalties')
            .update(updates)
            .eq('id', royalty.id)
            .not('status', 'in', '("SUCCESSFUL","FAILED")')
            .select('id')
            .maybeSingle();

        if (error) throw error;
        if (!data) {
            console.log(`Flutterwave royalty transfer ${id || reference} was already finalized.`);
        }
        return res.sendStatus(200);
    } catch (error) {
        console.error('Failed to update author royalty from Flutterwave webhook:', error);
        return res.sendStatus(500);
    }
});

app.use((err, req, res, next) => {
    console.error(
        `Request failed for ${req.method} ${req.originalUrl}:`,
        err?.stack || err
    );
    if (res.headersSent) return next(err);
    const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600
        ? err.status
        : 500;
    return res.status(status).json({
        error: status === 413 ? 'Request body is too large.' : (err.message || 'Internal server error.')
    });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🚀 GleanWord backend server running on port ${PORT}`);
});