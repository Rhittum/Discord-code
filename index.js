const { Client, GatewayIntentBits, Partials, quote, EmbedBuilder, AttachmentBuilder } = require('discord.js')
const axios = require('axios')
const puppeteer = require('puppeteer');
const path = require('path');
const pino = require('pino');
const fs = require('fs-extra');
const cheerio = require('cheerio');
const { resolve } = require('dns');
require('dotenv').config()

const client = new Client({
	intents: [
		GatewayIntentBits.Guilds,
		GatewayIntentBits.GuildMessages,
		GatewayIntentBits.DirectMessages,
		GatewayIntentBits.MessageContent
	],
	partials: [Partials.Channel]
});

const Token = process.env.DISCORD_AUTH_KEY;

client.once('ready', () => {
	console.log(`Discord bot is online as ${client.user.tag}`);
});

async function fetchMetadataOnly(url) {
	try {
		const response = await axios.get(url, {
			headers: {
				'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
				'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*,q=0.8',
				'Accept-Language': 'en=US,en,q=0.5'
			},
			timeout: 7000,
			maxRedirects: 5
		});
		const $ = cheerio.load(response.data);

		const metadata = {
			title: $('meta[property="og:title"]').attr('content') || $('title').text() || 'Webpage Preview',
			siteName: $('meta[property="og:site_name"]').attr('content') || 'Link',
			description: $('meta[property="og:description"]').attr('content') || $('meta[name="description"]').attr('content') || '',
			image: $('meta[property="og:image"]').attr('content') || '', // Spotify/YouTube provide high-res album/thumbnail art here!
			themeColor: $('meta[name="theme-color"]').attr('content') || '#1DB954'
		};

		return { metadata, screenshotPath: null, useMetaImage: true };
	} catch (err) {
		console.error("Axios fallback scraping failed:", err.message);
		return {
			metadata: { title: 'Web Link Snapshot', siteName: 'External URL', description: url, image: '', themeColor: '#666666' }
		}; }
}

async function generateVisualPreview(url) {
	const domain = new URL(url).hostname.toLowerCase();

	// 1. Check if the target is a strict media app or firewall heavy domain
	if (domain.includes('spotify.com') || domain.includes('youtube.com') || domain.includes('youtu.be')) {
		console.log(`🥷 Bypassing heavy browser layout engine for media domain: ${domain}`);
		return await fetchMetadataOnly(url);
	}

	// 2. Fall back to Puppeteer execution for regular standard sites
	console.log(`🌐 Launching headless browser rendering pipeline for: ${domain}`);
	const browser = await puppeteer.launch({
		headless: 'new',
		args: ['--no-sandbox', '--disable-setuid-sandbox'],
	});

	try {
		const page = await browser.newPage();
		await page.setViewport({ width: 1000, height: 600 });

		// Anti-bot cloaking trick just in case
		await page.setUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');

		// Use domcontentloaded or networkidle2 instead of networkidle0 so tracking loops don't hang your app
		await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
		// await new Promise(resolve => setTimeout(resolve, 3000));

		const screenshotPath = `temp_preview_${Date.now()}.png`;
		await page.screenshot(setTimeout(3000), { path: screenshotPath, fullPage: false });

		const metadata = await page.evaluate(() => {
			const getMeta = (prop) => {
				const el = document.querySelector(`meta[property="${prop}"], meta[name="${prop}"]`);
				return el ? el.getAttribute('content') : null;
			};
			return {
				title: document.title,
				siteName: getMeta('og:site_name'),
				description: getMeta('og:description') || getMeta('description'),
				image: getMeta('og:image'),
				themeColor: getMeta('theme-color')
			};
		});

		await browser.close();
		return { metadata, screenshotPath, useMetaImage: false };

	} catch (err) {
		await browser.close();
		console.error("Puppeteer rendering failure, attempting hard text extraction fallback...");
		return await fetchMetadataOnly(url); // If browser fails/timeouts entirely, try to save it via Axios
	}
}

client.on('messageCreate', async (message) => {

	console.log(`--- New Message Detected ---`);
	console.log(`Author: ${message.author.tag}`);
	console.log(`Channel Type: ${message.channel.type}`);
	console.log(`Raw Content: "${message.content}"`);
	console.log(`----------------------------`);

	if (message.author.bot) return;

	const body = message.content.trim();

	if (body.startsWith('!run')) {

		try {
			const parts = body.split('---input---');
			const rawCodePart = parts[0].trim();
			const userInputData = parts[1] ? (parts[2] ? parts.slice(1).join('---input---').trim() : parts[1].trim()) : '';
			const lines = rawCodePart.split('\n');
			const language = lines[0].replace('!run', '').trim().split(' ')[0];
			const code = lines.slice(1).join('\n').replace(/```[a-z]*\n|```/g, '').trim();

			if (!code) {
				return message.reply("❌ Please provide code to execute.");
			}

			const response = await axios.post('http://localhost:2000/api/v2/execute', {
				language: language,
				version: '*',
				files: [{ content: code }],
				stdin: userInputData
			});
			const output = response.data.run.output || 'Code executed successfully with no terminal output output.';
			const safeOutput = output.length > 1900 ? output.substring(0, 1900) + '\n...[Output Truncated]' : output;
			await message.reply(`\`\`\`text\n${safeOutput}\n\`\`\``);
		} catch (error) {
			console.log(error);
			await message.reply("❌ Error communicating with the local Piston engine.");
		}
	}

	if (body.startsWith('!info')) {
		// Fix: Correctly strip the '!info ' command word
		let url = body.replace('!info', '').trim().split(' ')[0];

		if (!url) {
			await message.reply(`Usage: !info <url>`);
			return;
		}
		if (!url.startsWith("https://") && !url.startsWith("http://")) url = "https://"+url;

		try {
			console.log(`Launching Puppeteer viewport engine for URL: ${url}`);
			const result = await generateVisualPreview(url);

			if (!result || !result.metadata) {
				return await message.reply(`Could not fetch preview data for this link. The host timed out or refused the connection.`);
			}

			const embed = new EmbedBuilder()
				.setTitle(result.metadata.title || 'No Web title Available.')
				.setURL(url)
				.setDescription(result.metadata.description || 'No Description provided.')
				.setFooter({ text: 'Generated via Code Bot' })
				.setColor(result.metadata.themeColor && result.metadata.themeColor.startsWith('#') ? result.metadata.themeColor : '#1DB954')

			if (result.metadata.siteName) embed.setAuthor({ name: result.metadata.siteName });

			const payload = { embeds: [embed] };
			const filesToDelete = [];

			if (result.screenshotPath) {
				const file = new AttachmentBuilder(result.screenshotPath);
				embed.setImage(`attachment://${path.basename(result.screenshotPath)}`);
				payload.files = [file];
				filesToDelete.push(result.screenshotPath);
			} else if (result.metadata.image) {
				embed.setImage(result.metadata.image);
			}

			await message.reply(payload);

			for (const filePath in filesToDelete) {
				try {
					await fs.remove(filePath);
					console.log(`Successfully cleaned up local cache file: ${filePath}`);
				} catch (cleanupErr) {
					console.error("Non-fatal storage cleanup error:", cleanupErr.message);
				}
			}
		} catch (error) {
			console.error("Puppeteer failure processing payload:", error);
			await message.reply(`Failed to compile webpage preview: ${error.message}`);
		}
	}



});



client.login(Token)
