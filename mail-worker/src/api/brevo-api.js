import app from '../hono/hono';
import brevoService from '../service/brevo-service';
import emailService from '../service/email-service';

// Brevo 事务邮件 webhook
// 后台地址填写：https://<你的域名>/api/webhooks/brevo?token=<BREVO_WEBHOOK_TOKEN>
app.post('/webhooks/brevo', async (c) => {

	// Brevo 不对 webhook 签名，用 URL 上的 token 做一层校验（环境变量未配置时跳过）
	const secret = c.env.brevo_webhook_token;
	if (secret && c.req.query('token') !== secret) {
		return c.text('forbidden', 403);
	}

	let body;
	try {
		body = await c.req.json();
	} catch (e) {
		return c.text('invalid json', 400);
	}

	try {
		const params = brevoService.toStatusParams(body);

		// opened / click / proxy_open 等事件不参与状态机，直接 200 让 Brevo 停止重推
		if (!params) {
			return c.text('ignored', 200);
		}

		const emailRow = await emailService.updateEmailStatus(c, params);

		if (!emailRow) {
			// 历史数据、重复投递或测试事件：记录后正常返回，避免 Brevo 连续收到 500 后熔断关闭 webhook
			console.warn(`brevo webhook: unknown message-id ${params.resendEmailId}, event ${body.event}`);
		}

		return c.text('success', 200);
	} catch (e) {
		console.error('brevo webhook error', e);
		return c.text(e.message, 500);
	}
});
