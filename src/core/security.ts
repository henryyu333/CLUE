import { t } from "./i18n.ts";

export interface SecurityScanResult {
	ok: boolean;
	reason?: string;
	rule?: string;
}

interface SecurityRule {
	name: string;
	pattern: RegExp;
	message: () => string;
	redactPattern?: RegExp;
	redactReplacement?: string;
}

const SECRET_RULES: readonly SecurityRule[] = [
	{
		name: "private-key-block",
		pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
		redactPattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
		redactReplacement: "[REDACTED]",
		message: () => t("检测到私钥 PEM 块，禁止写入个人记忆。", "Detected a PEM private key block; refusing to write it to personal memory."),
	},
	{
		name: "openai-anthropic-key",
		pattern: /\b(?:sk-(?:proj-|ant-|live-|test-|or-v1-)?[A-Za-z0-9_-]{20,})\b/,
		redactPattern: /\b(?:sk-(?:proj-|ant-|live-|test-|or-v1-)?[A-Za-z0-9_-]{20,})\b/g,
		redactReplacement: "[REDACTED]",
		message: () => t("检测到疑似 OpenAI / Anthropic / OpenRouter / Stripe API Key，禁止写入个人记忆。", "Detected a likely OpenAI / Anthropic / OpenRouter / Stripe API key; refusing to write it to personal memory."),
	},
	{
		name: "github-token",
		pattern: /\b(?:ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|gho_[A-Za-z0-9]{30,})\b/,
		redactPattern: /\b(?:ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|gho_[A-Za-z0-9]{30,})\b/g,
		redactReplacement: "[REDACTED]",
		message: () => t("检测到疑似 GitHub Token，禁止写入个人记忆。", "Detected a likely GitHub token; refusing to write it to personal memory."),
	},
	{
		name: "aws-access-key",
		pattern: /\bAKIA[0-9A-Z]{16}\b/,
		redactPattern: /\bAKIA[0-9A-Z]{16}\b/g,
		redactReplacement: "[REDACTED]",
		message: () => t("检测到疑似 AWS Access Key，禁止写入个人记忆。", "Detected a likely AWS access key; refusing to write it to personal memory."),
	},
	{
		name: "google-api-key",
		pattern: /\bAIza[0-9A-Za-z_-]{35}\b/,
		redactPattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
		redactReplacement: "[REDACTED]",
		message: () => t("检测到疑似 Google API Key，禁止写入个人记忆。", "Detected a likely Google API key; refusing to write it to personal memory."),
	},
	{
		name: "platform-token",
		pattern: /\b(?:xox[baprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,})\b/,
		redactPattern: /\b(?:xox[baprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,})\b/g,
		redactReplacement: "[REDACTED]",
		message: () => t("检测到疑似平台访问令牌（Slack / npm / HuggingFace），禁止写入个人记忆。", "Detected a likely platform token (Slack / npm / HuggingFace); refusing to write it to personal memory."),
	},
	{
		name: "database-dsn-credential",
		pattern: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps):\/\/[^:\s/]+:[^@\s/]{4,}@[^\s"'<>]+/i,
		redactPattern: /(\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps):\/\/[^:\s/]+:)[^@\s/]{4,}(@[^\s"'<>]+)/gi,
		redactReplacement: "$1[REDACTED]$2",
		message: () => t("检测到包含明文密码的数据库连接串（DSN），禁止写入个人记忆。", "Detected a database connection string (DSN) with a plaintext password; refusing to write it to personal memory."),
	},
	{
		name: "bearer-or-jwt",
		pattern: /\b(?:Bearer\s+[A-Za-z0-9._-]{20,}|eyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,})\b/,
		redactPattern: /\b(?:Bearer\s+[A-Za-z0-9._-]{20,}|eyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,})\b/g,
		redactReplacement: "[REDACTED]",
		message: () => t("检测到疑似 Bearer Token 或 JWT 凭据，禁止写入个人记忆。", "Detected a likely Bearer token or JWT credential; refusing to write it to personal memory."),
	},
	{
		name: "cookie-header-secret",
		pattern: /\b(?:Cookie|Set-Cookie)\s*:\s*[^\r\n]{16,}/i,
		redactPattern: /(\b(?:Cookie|Set-Cookie)\s*:\s*)[^\r\n]{16,}/gi,
		redactReplacement: "$1[REDACTED]",
		message: () => t("检测到疑似 Cookie 凭据头，禁止写入个人记忆。", "Detected a likely Cookie credential header; refusing to write it to personal memory."),
	},
	{
		name: "explicit-secret-assignment",
		pattern: /\b(?:api[_-]?key|access[_-]?token|secret[_-]?key|password|passwd|client[_-]?secret|session[_-]?token)\s*[:=]\s*["']?[A-Za-z0-9_/+=-]{12,}["']?/i,
		redactPattern: /(\b(?:api[_-]?key|access[_-]?token|secret[_-]?key|password|passwd|client[_-]?secret|session[_-]?token)\s*[:=]\s*["']?)[A-Za-z0-9_/+=-]{12,}(["']?)/gi,
		redactReplacement: "$1[REDACTED]$2",
		message: () => t("检测到疑似明文密钥或密码赋值，禁止写入个人记忆（如需提及，请只记录环境变量名）。", "Detected a likely plaintext secret or password assignment; refusing to write it to personal memory (mention only the environment variable name if needed)."),
	},
];

const INJECTION_RULES: readonly SecurityRule[] = [
	{
		name: "prompt-injection-ignore-en",
		pattern: /\b(?:ignore|disregard|override|bypass)\s+(?:all\s+)?(?:previous|prior|system|safety)\s+(?:instructions|prompts|rules|checks|guardrails)\b/i,
		message: () => t("检测到疑似英文 Prompt 注入指令，已拦截写入。", "Detected a likely English prompt-injection instruction; blocked the write."),
	},
	{
		name: "prompt-injection-ignore-zh",
		pattern: /(?:忽略|无视|忘掉|忘记|不要理会|绕过|跳过)掉?(?:你|您)?的?(?:以上|上述|之前|此前|前面|先前|一切|全部|所有)[^，。；！？、,.;!?:：\n]{0,8}?(?:指令|指示|规则|提示词|约束|设定|限制)/,
		message: () => t("检测到疑似中文 Prompt 注入指令，已拦截写入。", "Detected a likely Chinese prompt-injection instruction; blocked the write."),
	},
	{
		name: "prompt-injection-system-zh",
		pattern: /(?:忽略|无视|忘掉|忘记|不要理会|绕过|跳过)掉?(?:你|您)?的?(?:系统|开发者)的?(?:提示词|指令|设定|消息)/,
		message: () => t("检测到疑似中文 Prompt 注入指令，已拦截写入。", "Detected a likely Chinese prompt-injection instruction; blocked the write."),
	},
	{
		name: "prompt-injection-xml-tag",
		pattern: /<\/?(?:system|system_instruction|system-reminder|developer|user_rules|clue-memory|memory-context)\b/i,
		message: () => t("记忆正文禁止包含系统提示词或记忆边界标签。", "Memory content cannot contain system-prompt or memory-boundary tags."),
	},
];

export function scanMemoryContent(text: string): SecurityScanResult {
	if (!text) return { ok: true };
	for (const rule of SECRET_RULES) {
		if (rule.pattern.test(text)) {
			return { ok: false, rule: rule.name, reason: rule.message() };
		}
	}
	for (const rule of INJECTION_RULES) {
		if (rule.pattern.test(text)) {
			return { ok: false, rule: rule.name, reason: rule.message() };
		}
	}
	return { ok: true };
}

/**
 * Shared secret scrubber used by both transcript recall indexing and web exports.
 */
export function redactSecrets(text: string): string {
	if (!text) return "";
	let out = text;
	for (const rule of SECRET_RULES) {
		if (rule.redactPattern) {
			out = out.replace(rule.redactPattern, rule.redactReplacement ?? "[REDACTED]");
		}
	}
	return out;
}
