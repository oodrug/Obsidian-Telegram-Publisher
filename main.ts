import {
	Plugin,
	PluginSettingTab,
	Setting,
	Modal,
	Menu,
	Editor,
	MarkdownView,
	Notice,
	TFile,
	requestUrl,
} from 'obsidian';

interface TelegramPublisherSettings {
	botToken: string;
	channels: string[];
	caption: string;
}

const DEFAULT_SETTINGS: TelegramPublisherSettings = {
	botToken: '',
	channels: [],
	caption: '',
};

const TELEGRAM_TEXT_LIMIT = 4096;
const CHUNK_TARGET = 4000;
const BUTTON_CLASS = 'telegram-publisher-button';

export default class TelegramPublisherPlugin extends Plugin {
	settings: TelegramPublisherSettings = DEFAULT_SETTINGS;

	async onload(): Promise<void> {
		await this.loadSettings();
		this.addSettingTab(new TelegramPublisherSettingTab(this.app, this));

		this.addCommand({
			id: 'send-current-note-to-telegram',
			name: 'Отправить заметку в Telegram',
			callback: () => this.sendCurrentNote(),
		});

		this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.refreshButton()));
		this.registerEvent(this.app.workspace.on('layout-change', () => this.refreshButton()));
		this.registerEvent(this.app.workspace.on('editor-menu', (menu: Menu, editor: Editor, info) => {
			const selection = editor.getSelection();
			const filePath = info.file?.path;
			if (!selection.trim() || !filePath) return;
			menu.addItem((item) => item
				.setTitle('Отправить выделение в Telegram')
				.setIcon('send')
				.onClick(() => void this.sendCurrentNote(selection, filePath)));
		}));
		this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
			if (!(file instanceof TFile) || !isImageFile(file)) return;
			menu.addItem((item) => item
				.setTitle('Отправить изображение в Telegram')
				.setIcon('image')
				.onClick(() => void this.sendImageFile(file)));
		}));
		this.refreshButton();
		// Run in the background so network latency never blocks plugin startup.
		window.setTimeout(() => void this.checkAndUpdate(true), 1500);
	}

	onunload(): void {
		this.removeButtons();
	}

	async loadSettings(): Promise<void> {
		const saved = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
		const legacy = saved as TelegramPublisherSettings & { channel?: string };
		if (!Array.isArray(legacy.channels)) legacy.channels = legacy.channel?.trim() ? [legacy.channel.trim()] : [];
		delete legacy.channel;
		this.settings = legacy;
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	async checkAndUpdate(silent: boolean): Promise<void> {
		try {
			const response = await requestUrl({
				url: 'https://api.github.com/repos/oodrug/Obsidian-Telegram-Publisher/releases/latest',
				headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Obsidian-Telegram-Publisher' },
				throw: false,
			});
			if (response.status !== 200) throw new Error(`GitHub API вернул HTTP ${response.status}`);
			const release = response.json as {
				tag_name?: string;
				name?: string;
				html_url?: string;
				assets?: Array<{ name: string; browser_download_url: string }>;
			};
			const version = (release.tag_name ?? release.name ?? '').replace(/^v/i, '').trim();
			if (!version || compareVersions(version, this.manifest.version) <= 0) {
				if (!silent) new Notice('Установлена последняя версия плагина.');
				return;
			}

			const assets = release.assets ?? [];
			const updateFiles = ['main.js', 'manifest.json', 'styles.css'];
			const urls = new Map(assets.map((asset) => [asset.name, asset.browser_download_url]));
			if (!urls.has('main.js') || !urls.has('manifest.json')) {
				throw new Error('В GitHub Release отсутствуют main.js или manifest.json.');
			}
			// manifest.dir is the actual vault-relative plugin directory; it also
			// handles custom config/plugin locations and avoids assuming the folder name.
			const directory = this.manifest.dir || `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
			if (!(await this.app.vault.adapter.exists(directory))) {
				await this.app.vault.adapter.mkdir(directory);
			}
			for (const filename of updateFiles) {
				const url = urls.get(filename);
				if (!url) {
					if (filename === 'styles.css') continue;
					throw new Error(`В GitHub Release отсутствует ${filename}.`);
				}
				const fileResponse = await requestUrl({ url, throw: false });
				if (fileResponse.status < 200 || fileResponse.status >= 300) {
					throw new Error(`Не удалось скачать ${filename} (HTTP ${fileResponse.status}).`);
				}
				await this.app.vault.adapter.write(`${directory}/${filename}`, fileResponse.text);
			}
			new Notice(`Загружено обновление ${version}. Перезапустите Obsidian или отключите и снова включите плагин, чтобы применить его.`);
		} catch (error) {
			console.error('[Telegram Publisher] GitHub update check failed:', error);
			if (!silent) new Notice(error instanceof Error ? `Проверка обновлений не удалась: ${error.message}` : 'Проверка обновлений не удалась.');
		}
	}

	private removeButtons(): void {
		document.querySelectorAll(`.${BUTTON_CLASS}`).forEach((button) => button.remove());
	}

	private refreshButton(): void {
		this.removeButtons();
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!view) return;

		const header = view.containerEl.querySelector<HTMLElement>('.view-header-title-container');
		if (!header) return;

		const button = header.createEl('button', {
			cls: `clickable-icon ${BUTTON_CLASS}`,
			attr: { 'aria-label': 'Отправить заметку в Telegram', title: 'Отправить заметку в Telegram' },
		});
		button.setAttribute('type', 'button');
		button.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M21.4 3.6 18.2 20c-.2 1.2-.9 1.5-1.8.9l-5-3.7-2.4 2.3c-.3.3-.5.5-1 .5l.4-5.1 9.3-8.4c.4-.4-.1-.6-.6-.2L5.6 13.6.7 12.1c-1.1-.3-1.1-1.1.2-1.6L20 3c.9-.3 1.7.2 1.4.6Z"/></svg>';
		button.addEventListener('click', (event) => {
			event.preventDefault();
			event.stopPropagation();
			void this.sendCurrentNote();
		});
	}

	private async sendCurrentNote(textOverride?: string, sourcePath?: string): Promise<void> {
		const token = this.settings.botToken.trim();
		const channels = this.settings.channels.map(parseChannel).filter((entry) => entry.target);
		if (!token || channels.length === 0) {
			new Notice('Заполните токен бота и добавьте хотя бы один канал в настройках Telegram Publisher.');
			return;
		}

		const file = sourcePath ? this.app.vault.getAbstractFileByPath(sourcePath) : this.app.workspace.getActiveFile();
		if (!(file instanceof TFile) || file.extension !== 'md') {
			new Notice('Откройте Markdown-заметку для отправки.');
			return;
		}

		const selected = channels.length === 1 ? channels[0] : await chooseChannel(this.app, channels);
		if (!selected) return;

		try {
			const noteText = textOverride ?? await this.app.vault.cachedRead(file);
			const imageLinks = extractImageLinks(noteText);
			const plainNote = stripMarkdown(noteText);
			const plainCaption = stripMarkdown(this.settings.caption.trim());
			const fullText = plainCaption
				? `${plainCaption}\n\n${plainNote}`
				: plainNote;
			if (!fullText.trim() && imageLinks.length === 0) {
				new Notice('Заметка пустая — нечего отправлять.');
				return;
			}
			const topicMatch = selected.target.match(/^(-?\d+)_([0-9]+)$/);
			const chatId = topicMatch ? topicMatch[1] : selected.target;
			const messageThreadId = topicMatch ? Number(topicMatch[2]) : undefined;
			const chunks = splitTelegramText(fullText, CHUNK_TARGET);
			for (const chunk of chunks) await this.sendMessage(token, chatId, chunk, messageThreadId);
			for (const imageLink of imageLinks) {
				const imageFile = this.app.metadataCache.getFirstLinkpathDest(imageLink, file.path);
				if (!imageFile || !isImageFile(imageFile)) {
					console.warn('[Telegram Publisher] Image attachment not found or unsupported:', imageLink);
					continue;
				}
				await this.sendPhoto(token, chatId, imageFile, messageThreadId);
			}
			new Notice(chunks.length === 1
				? `Заметка отправлена в ${selected.label}.`
				: `Заметка отправлена в ${selected.label} (${chunks.length} сообщений).`);
		} catch (error) {
			console.error('[Telegram Publisher] Send failed:', error);
			new Notice(error instanceof Error ? error.message : 'Не удалось отправить заметку в Telegram.');
		}
	}

	private async sendImageFile(file: TFile): Promise<void> {
		const token = this.settings.botToken.trim();
		const channels = this.settings.channels.map(parseChannel).filter((entry) => entry.target);
		if (!token || channels.length === 0) {
			new Notice('Заполните токен бота и добавьте канал в настройках.');
			return;
		}
		const selected = channels.length === 1 ? channels[0] : await chooseChannel(this.app, channels);
		if (!selected) return;
		try {
			const topicMatch = selected.target.match(/^(-?\d+)_([0-9]+)$/);
			await this.sendPhoto(token, topicMatch ? topicMatch[1] : selected.target, file, topicMatch ? Number(topicMatch[2]) : undefined);
			new Notice(`Изображение отправлено в ${selected.label}.`);
		} catch (error) {
			console.error('[Telegram Publisher] Image send failed:', error);
			new Notice(error instanceof Error ? error.message : 'Не удалось отправить изображение в Telegram.');
		}
	}

	private async sendPhoto(token: string, channel: string, file: TFile, messageThreadId?: number): Promise<void> {
		const maxBytes = 10 * 1024 * 1024;
		if (file.stat.size > maxBytes) throw new Error(`Изображение «${file.name}» превышает лимит 10 МБ для отправки.`);
		const bytes = await this.app.vault.adapter.readBinary(file.path);
		const boundary = `----ObsidianTelegram${Date.now().toString(16)}`;
		const fields: Array<[string, string]> = [['chat_id', channel]];
		if (messageThreadId !== undefined) fields.push(['message_thread_id', String(messageThreadId)]);
		const encoder = new TextEncoder();
		const parts: Uint8Array[] = [];
		for (const [name, value] of fields) {
			parts.push(encoder.encode(`--${boundary}\\r\\nContent-Disposition: form-data; name="${name}"\\r\\n\\r\\n${value}\\r\\n`));
		}
		const mime = imageMime(file.extension);
		parts.push(encoder.encode(`--${boundary}\\r\\nContent-Disposition: form-data; name="photo"; filename="${file.name.replace(/[\\r\\n\\"]/g, '_')}"\\r\\nContent-Type: ${mime}\\r\\n\\r\\n`));
		parts.push(new Uint8Array(bytes));
		parts.push(encoder.encode(`\\r\\n--${boundary}--\\r\\n`));
		const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
		const body = new Uint8Array(total);
		let offset = 0;
		for (const part of parts) { body.set(part, offset); offset += part.byteLength; }

		const response = await requestUrl({
			url: `https://api.telegram.org/bot${token}/sendPhoto`,
			method: 'POST',
			contentType: `multipart/form-data; boundary=${boundary}`,
			body: body.buffer,
			throw: false,
		});
		const result = response.json as { ok?: boolean; description?: string; error_code?: number };
		if (response.status < 200 || response.status >= 300 || !result.ok) {
			console.error('[Telegram Publisher] Telegram photo API error:', response.status, result.error_code, result.description);
			if (response.status === 403) throw new Error('Боту запрещено отправлять изображения в этот канал/тему.');
			throw new Error(`Telegram не принял изображение: ${result.description ?? `HTTP ${response.status}`}`);
		}
	}

	private async sendMessage(token: string, channel: string, text: string, messageThreadId?: number): Promise<void> {
		// Telegram's documented endpoint uses the raw Bot API token in the path.
		// Bot tokens consist of URL-path-safe characters (digits, colon, letters, underscore, dash).
		const url = `https://api.telegram.org/bot${token}/sendMessage`;
		const response = await requestUrl({
			url,
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				chat_id: channel,
				text,
				...(messageThreadId !== undefined ? { message_thread_id: messageThreadId } : {}),
			}),
			throw: false,
		});

		let result: { ok?: boolean; description?: string; error_code?: number };
		try {
			result = response.json as typeof result;
		} catch {
			throw new Error('Telegram вернул некорректный ответ. Проверьте подключение и настройки бота.');
		}
		if (response.status < 200 || response.status >= 300 || !result.ok) {
			const description = result.description ?? '';
			console.error('[Telegram Publisher] Telegram API error:', response.status, result.error_code, description);
			if (response.status === 401) throw new Error('Токен бота недействителен. Проверьте его в настройках.');
			if (response.status === 403) throw new Error('Боту запрещено публиковать в этом канале. Добавьте его администратором с правом отправки сообщений.');
			if (response.status === 400) throw new Error('Telegram не принял сообщение или канал. Проверьте username/ID канала и формат текста.');
			throw new Error(`Ошибка Telegram API${result.error_code ? ` (${result.error_code})` : ''}: ${description || 'проверьте настройки и подключение.'}`);
		}
	}
}

interface ChannelEntry { label: string; target: string; }

function isImageFile(file: TFile): boolean {
	return ['png', 'jpg', 'jpeg'].includes(file.extension.toLowerCase());
}

function imageMime(extension: string): string {
	const ext = extension.toLowerCase();
	if (ext === 'jpg') return 'image/jpeg';
	if (ext === 'svg') return 'image/svg+xml';
	return `image/${ext}`;
}

function extractImageLinks(markdown: string): string[] {
	const links: string[] = [];
	const patterns = [/!\[\[([^\]]+)\]\]/g, /!\[[^\]]*\]\(([^)]+)\)/g];
	for (const pattern of patterns) {
		for (const match of markdown.matchAll(pattern)) {
			let target = match[1].split('|')[0].trim();
			if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1);
			target = target.split(/\s+['"]/)[0];
			if (target && !/^https?:\/\//i.test(target) && !links.includes(target)) links.push(target);
		}
	}
	return links;
}

function compareVersions(left: string, right: string): number {
	const parse = (version: string) => version.split('.').map((part) => Number.parseInt(part, 10) || 0);
	const a = parse(left);
	const b = parse(right);
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		const diff = (a[i] ?? 0) - (b[i] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

function parseChannel(line: string): ChannelEntry {
	const separator = line.indexOf('|');
	if (separator < 0) return { label: line.trim(), target: line.trim() };
	const label = line.slice(0, separator).trim();
	const target = line.slice(separator + 1).trim();
	return { label: label || target, target };
}

function chooseChannel(app: TelegramPublisherPlugin['app'], channels: ChannelEntry[]): Promise<ChannelEntry | undefined> {
	return new Promise((resolve) => {
		const modal = new Modal(app);
		let selected: ChannelEntry | undefined;
		modal.setTitle('Выберите Telegram-канал');
		for (const channel of channels) {
			new Setting(modal.contentEl)
				.setName(channel.label)
				.setDesc(channel.target)
				.addButton((button) => button
					.setButtonText('Выбрать')
					.setCta()
					.onClick(() => { selected = channel; modal.close(); }));
		}
		modal.onClose = () => resolve(selected);
		modal.open();
	});
}

function stripMarkdown(markdown: string): string {
	return markdown
		.replace(/!\[\[[^\]]+\]\]/g, '')
		// Keep code content while removing fenced-code markers.
		.replace(/^[\t ]*```[^\n]*\n?/gm, '')
		.replace(/^[\t ]*~~~[^\n]*\n?/gm, '')
		// Convert images and links to readable labels, retaining link destinations.
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
		.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)(?:\s+[^)]*)?\)/g, '$1 ($2)')
		.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
		.replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
		.replace(/^[\t ]*\[[^\]]+\]:[\t ]*\S+.*$/gm, '')
		// Use horizontal whitespace only here; using \s would consume line breaks.
		.replace(/^[\t ]{0,3}#{1,6}[\t ]+/gm, '')
		.replace(/^[\t ]*>+[\t ]?/gm, '')
		.replace(/^[\t ]*(?:[-+*]|\d+[.)])[\t ]+/gm, '')
		.replace(/^[\t ]*(?:-{3,}|\*{3,}|_{3,})[\t ]*$/gm, '')
		// Strip inline code, emphasis, strike-through, and HTML tags.
		.replace(/(`+)(.*?)\1/g, '$2')
		.replace(/\*\*(.*?)\*\*/g, '$1')
		.replace(/__(.*?)__/g, '$1')
		.replace(/\*(.*?)\*/g, '$1')
		.replace(/_(.*?)_/g, '$1')
		.replace(/~~(.*?)~~/g, '$1')
		.replace(/<[^>]+>/g, '')
		.replace(/\\([\\`*_{}\[\]()#+.!|>~-])/g, '$1')
		.trim();
}

function splitTelegramText(text: string, limit: number): string[] {
	const chunks: string[] = [];
	let remaining = text;
	while (remaining.length > limit) {
		let cut = Math.min(CHUNK_TARGET, limit);
		// Prefer a line or word boundary, but always make progress; Array.from avoids
		// splitting a surrogate pair (for example, many emoji).
		const chars = Array.from(remaining);
		cut = Math.min(cut, chars.length);
		let boundary = -1;
		for (let i = cut - 1; i >= Math.floor(cut * 0.65); i--) {
			if (chars[i] === '\n') { boundary = i + 1; break; }
		}
		if (boundary < 0) {
			for (let i = cut - 1; i >= Math.floor(cut * 0.65); i--) {
				if (/\s/u.test(chars[i])) { boundary = i + 1; break; }
			}
		}
		if (boundary < 1) boundary = cut;
		chunks.push(chars.slice(0, boundary).join(''));
		remaining = chars.slice(boundary).join('');
	}
	if (remaining.length > 0) chunks.push(remaining);
	return chunks;
}

class TelegramPublisherSettingTab extends PluginSettingTab {
	plugin: TelegramPublisherPlugin;

	constructor(app: TelegramPublisherPlugin['app'], plugin: TelegramPublisherPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		containerEl.createEl('h2', { text: 'Telegram Publisher' });
		containerEl.createEl('p', {
			text: 'Добавьте бота в канал как администратора и выдайте ему право публиковать сообщения. Токен хранится в настройках плагина на этом устройстве.',
			cls: 'telegram-publisher-help',
		});

		new Setting(containerEl)
			.setName('Telegram Bot Token')
			.setDesc('Токен, полученный у @BotFather. Не передавайте его посторонним.')
			.addText((text) => {
				text.setPlaceholder('123456:ABC-…').setValue(this.plugin.settings.botToken);
				text.inputEl.type = 'password';
				text.inputEl.autocomplete = 'new-password';
				text.onChange(async (value) => {
					this.plugin.settings.botToken = value.trim();
					await this.plugin.saveSettings();
				});
			})
			.addButton((button) => button
				.setButtonText('Очистить')
				.setTooltip('Удалить сохранённый токен')
				.onClick(async () => {
					this.plugin.settings.botToken = '';
					await this.plugin.saveSettings();
					this.display();
				}));

		new Setting(containerEl)
			.setName('Каналы')
			.setDesc('По одному каналу на строку. Для темы форума укажите ID как chatID_threadID, например -1002369340248_2. Подпись: Новости | -1002369340248_2')
			.addTextArea((text) => text
				.setPlaceholder('@my_channel\nРабота | -1001234567890')
				.setValue(this.plugin.settings.channels.join('\n'))
				.onChange(async (value) => {
					this.plugin.settings.channels = value.split('\n').map((line) => line.trim()).filter(Boolean);
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Обновления')
			.setDesc('Плагин автоматически проверяет GitHub при запуске. Новые файлы загружаются, для применения потребуется перезапуск или пере-включение плагина.')
			.addButton((button) => button
				.setButtonText('Проверить сейчас')
				.onClick(() => void this.plugin.checkAndUpdate(false)));

		new Setting(containerEl)
			.setName('Подпись')
			.setDesc('Необязательный текст, который будет добавлен перед содержимым заметки.')
			.addTextArea((text) => text
				.setPlaceholder('Опционально')
				.setValue(this.plugin.settings.caption)
				.onChange(async (value) => {
					this.plugin.settings.caption = value;
					await this.plugin.saveSettings();
				}));
	}
}

// Keep this import referenced in generated declarations/type checks across Obsidian versions.
void (undefined as unknown as TFile);
