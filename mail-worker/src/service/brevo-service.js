import { t } from '../i18n/i18n';
import BizError from '../error/biz-error';
import { emailConst } from '../const/entity-const';

const BREVO_ENDPOINT = 'https://api.brevo.com/v3/smtp/email';

// Brevo 附件扩展名白名单（官方限制，不在列表内会直接 400）
const ATTACHMENT_EXT_WHITELIST = new Set([
	'xlsx', 'xls', 'ods', 'docx', 'docm', 'doc', 'csv', 'pdf', 'txt', 'gif', 'jpg', 'jpeg',
	'png', 'tif', 'tiff', 'rtf', 'bmp', 'cgm', 'css', 'shtml', 'html', 'htm', 'zip', 'xml',
	'ppt', 'pptx', 'tar', 'ez', 'ics', 'mobi', 'msg', 'pub', 'eps', 'odt', 'mp3', 'm4a',
	'm4v', 'wma', 'ogg', 'flac', 'wav', 'aif', 'aifc', 'aiff', 'mp4', 'mov', 'avi', 'mkv',
	'mpeg', 'mpg', 'wmv', 'pkpass', 'xlsm'
]);

// 单封邮件（正文 + 附件 base64）请求体上限，Brevo 侧限制 10MB
const MAX_MESSAGE_BYTES = 10 * 1024 * 1024;
// 单次请求收件人上限（Brevo 文档：单封 to 上限 100，这里取安全值）
const MAX_RECIPIENTS_PER_CALL = 99;
// 可重试的 HTTP 状态
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

const brevoService = {

	endpoint: BREVO_ENDPOINT,
	attachmentExtWhitelist: ATTACHMENT_EXT_WHITELIST,

	// 附件扩展名是否被 Brevo 接受
	supportedAttachment(name = '') {
		const parts = String(name || '').split('.');
		if (parts.length < 2) return false;
		return ATTACHMENT_EXT_WHITELIST.has(parts.pop().toLowerCase());
	},

	// 把站内发件参数映射成 Brevo v3 /smtp/email 请求体
	buildPayload({ from, to, cc = [], bcc = [], subject, html, text, headers, replyTo, attachments = [], tags }) {
		const payload = {
			sender: { email: from.email, name: from.name || undefined },
			to: to.map(item => typeof item === 'string' ? { email: item } : { email: item.email, name: item.name }),
			subject,
			htmlContent: html || ''
		};

		// 纯文本为空时交给 Brevo 从 HTML 自动降级，不传 textContent
		if (text) payload.textContent = text;

		if (cc.length > 0) {
			payload.cc = cc.map(item => typeof item === 'string' ? { email: item } : { email: item.email, name: item.name });
		}

		if (bcc.length > 0) {
			payload.bcc = bcc.map(item => typeof item === 'string' ? { email: item } : { email: item.email, name: item.name });
		}

		// 回复邮件头：Brevo 要求 Title-Case，且可能拒收标准头，sendTransactional 内会自动降级重试
		if (headers && Object.keys(headers).length > 0) {
			payload.headers = headers;
		}

		if (replyTo) {
			payload.replyTo = typeof replyTo === 'string' ? { email: replyTo } : replyTo;
		}

		if (attachments.length > 0) {
			payload.attachment = attachments;
		}

		if (tags && tags.length > 0) {
			payload.tags = tags;
		}

		return payload;
	},

	// 请求体大小校验，避免被 Brevo 以 400 直接拒绝
	assertSize(payload) {
		const size = new TextEncoder().encode(JSON.stringify(payload)).length;
		if (size > MAX_MESSAGE_BYTES) {
			throw new BizError(t('brevoMessageTooLarge'));
		}
	},

	// 单封发送：一次 HTTP 请求，返回 { messageId }
	async sendTransactional(apiKey, params, { retry = 2, timeout = 20000 } = {}) {
		if (!apiKey) {
			throw new BizError(t('noSendProvider'));
		}

		if (!params.to || params.to.length === 0) {
			throw new BizError(t('recipientLimit'));
		}

		if (params.to.length > MAX_RECIPIENTS_PER_CALL) {
			throw new BizError(t('recipientLimit'));
		}

		let payload = this.buildPayload(params);
		this.assertSize(payload);

		let attempt = 0;
		let droppedHeaders = false;

		while (true) {
			try {
				return await this.request(apiKey, payload, timeout);
			} catch (error) {
				// Brevo 对部分标准头（In-Reply-To / References）可能直接 400，去掉 headers 再试一次
				if (!droppedHeaders && payload.headers && error.status === 400 && /header/i.test(error.brevoMessage || '')) {
					droppedHeaders = true;
					const { headers, ...rest } = payload;
					payload = rest;
					continue;
				}

				if (error.retryable && attempt < retry) {
					attempt += 1;
					await this.sleep(500 * Math.pow(2, attempt - 1));
					continue;
				}

				throw error;
			}
		}
	},

	async request(apiKey, payload, timeout) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeout);
		let resp;

		try {
			resp = await fetch(this.endpoint || BREVO_ENDPOINT, {
				method: 'POST',
				headers: {
					'api-key': apiKey,
					'content-type': 'application/json',
					'accept': 'application/json'
				},
				body: JSON.stringify(payload),
				signal: controller.signal
			});
		} catch (e) {
			const error = new BizError(`${t('brevoNetworkError')}: ${e.message}`, 502);
			error.retryable = true;
			throw error;
		} finally {
			clearTimeout(timer);
		}

		const raw = await resp.text();
		let data = {};
		try {
			data = raw ? JSON.parse(raw) : {};
		} catch (e) {
			data = { message: raw };
		}

		if (resp.ok) {
			return { messageId: data.messageId || null, raw: data };
		}

		throw this.toBizError(resp.status, data);
	},

	toBizError(status, data) {
		const message = data?.message || data?.error || `HTTP ${status}`;
		let error;

		if (status === 401 || status === 403) {
			error = new BizError(t('brevoApiKeyInvalid'), 502);
		} else if (status === 402) {
			error = new BizError(t('brevoQuotaExceeded'), 502);
		} else if (status === 429) {
			error = new BizError(t('brevoRateLimit'), 429);
		} else if (status === 400 && /sender|from|verified/i.test(message)) {
			error = new BizError(`${t('brevoSenderInvalid')} (${message})`, 400);
		} else if (status === 400 && /attachment|extension|file/i.test(message)) {
			error = new BizError(`${t('brevoAttachType')} (${message})`, 400);
		} else if (status >= 500) {
			error = new BizError(`${t('brevoApiError')}: ${message}`, 502);
		} else {
			error = new BizError(`${t('brevoApiError')}: ${message}`, 400);
		}

		error.status = status;
		error.brevoMessage = message;
		error.retryable = RETRYABLE_STATUS.has(status);
		return error;
	},

	sleep(ms) {
		return new Promise(resolve => setTimeout(resolve, ms));
	},

	// 把 Brevo webhook payload 转成 emailService.updateEmailStatus 需要的参数
	// 返回 null 表示该事件不需要更新（opened / click / proxy_open 等）
	toStatusParams(body) {
		if (!body || !body['message-id']) return null;

		const providerId = body['message-id'];
		const reason = body.reason || null;
		const base = { resendEmailId: providerId, status: emailConst.status.SENT, message: null };

		switch (body.event) {
			case 'request':
				return { ...base, status: emailConst.status.SENT };
			case 'delivered':
				return { ...base, status: emailConst.status.DELIVERED };
			case 'deferred':
				return { ...base, status: emailConst.status.DELAYED, message: reason };
			case 'soft_bounce':
				return { ...base, status: emailConst.status.DELAYED, message: reason || 'soft_bounce' };
			case 'hard_bounce':
				return { ...base, status: emailConst.status.BOUNCED, message: reason || 'hard_bounce' };
			case 'invalid_email':
				return { ...base, status: emailConst.status.BOUNCED, message: reason || 'invalid_email' };
			case 'blocked':
				return { ...base, status: emailConst.status.FAILED, message: reason || 'blocked' };
			case 'error':
				return { ...base, status: emailConst.status.FAILED, message: reason || 'error' };
			case 'spam':
			case 'unsubscribed':
				return { ...base, status: emailConst.status.COMPLAINED, message: body.event };
			default:
				return null;
		}
	}
};

export default brevoService;
