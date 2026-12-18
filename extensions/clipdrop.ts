// pi-clipdrop: you type on a Windows laptop; pi runs on a headless box behind SSH.
// Dragging a file into the terminal inserts a Windows path that does not exist there, and Ctrl+V
// of a screenshot goes nowhere. This extension rides an SSH reverse tunnel to a small helper on the
// laptop (helper/clipdrop-win.ps1):
//   - Ctrl+V fetches the laptop clipboard IMAGE, saves a PNG into the session workspace, pastes the path.
//   - on submit, Windows paths (`E:\x\y.mp4`, quoted or bare) in the text are fetched, saved, and rewritten
//     to their remote paths — the pdrop gesture without a command.
//   - /clip [win-path] does it explicitly (no argument = clipboard image).
// Files land in `<cwd>/.pi-drop/`, names sanitized, never clobbering anything.
// Headless-remote only: it never shadows pi's native Ctrl+V on a desktop machine.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createConnection } from "node:net";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DEFAULT_PORT = 7799;
const DROP_DIR = ".pi-drop";
const MAX_BYTES = 100 * 1024 * 1024;
/** One Windows path: quoted ("C:\a b" / 'C:\a b') or bare (not glued to a word), up to a space/quote/shell delimiter. */
const WIN_PATH = /"([A-Za-z]:\\[^"\n]+)"|'([A-Za-z]:\\[^'\n]+)'|(?<![\w:/])([A-Za-z]:\\[^\s"'<>|]*)/g;

const port = () => Number(process.env.PI_CLIPDROP_PORT || DEFAULT_PORT);
const isRemoteHeadless = () => !!process.env.SSH_CONNECTION && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && process.platform === "linux";
/** On WSL, C:\ paths map onto /mnt/c — worth rewriting even for a local pi session there. */
const inWsl = () => {
	try {
		return process.platform === "linux" && /microsoft/i.test(readFileSync("/proc/version", "utf8"));
	} catch {
		return false;
	}
};
/** Why the last helper request failed, so the notification can say more than "could not fetch". */
export let helperErr = "";

/**
 * One request line to the laptop over the tunnel; resolves with the payload bytes, an empty Buffer
 * for OK 0 (PING), or undefined on any failure (no tunnel, error, timeout). Text protocol: `OK <len>`
 * newline then len raw bytes, or `ERR <reason>`.
 */
export function helper(cmd: string, timeoutMs = 10000, targetPort = port()): Promise<Buffer | undefined> {
	return new Promise((resolve) => {
		const sock = createConnection({ host: "127.0.0.1", port: targetPort });
		let buf = Buffer.alloc(0);
		let need: number | undefined;
		helperErr = cmd === "PING" ? "" : helperErr;
		const finish = (v: Buffer | undefined) => {
			if (v === undefined && cmd !== "PING" && !helperErr) helperErr = "tunnel/agent unreachable";
			sock.destroy();
			resolve(v);
		};
		sock.setTimeout(timeoutMs, () => finish(undefined));
		sock.on("error", () => finish(undefined));
		sock.on("connect", () => sock.write(`${cmd}\n`));
		sock.on("data", (d) => {
			buf = Buffer.concat([buf, d]);
			if (need === undefined) {
				const nl = buf.indexOf(0x0a);
				if (nl < 0) return;
				const head = buf.subarray(0, nl).toString("utf8").trim();
				buf = buf.subarray(nl + 1);
				if (!head.startsWith("OK")) {
					helperErr = head.replace(/^ERR\s*/, "") || "error";
					return finish(undefined);
				}
				const n = Number(head.split(" ")[1]);
				if (!Number.isInteger(n) || n < 0 || n > MAX_BYTES) return finish(undefined);
				need = n;
				if (n === 0) return finish(Buffer.alloc(0));
			}
			if (buf.length >= need) finish(buf.subarray(0, need));
		});
	});
}

/** Device-supplied names become safe basenames: no path, no leading dots, no control bytes. (Mirrors pi-mobile's uploads.ts.) */
export function safeName(name: string): string {
	const base = String(name ?? "").split(/[\\/]/).pop() ?? "";
	const clean = base.replace(/[\u0000-\u001f\u007f]/g, "").replace(/^[.\s-]+/, "").trim().slice(0, 160);
	return clean || "upload";
}

/** Write into `<cwd>/.pi-drop/`, never clobbering: a taken name gets a short random suffix. */
export function saveDropped(cwd: string, name: string, bytes: Buffer): string {
	const dir = join(cwd, DROP_DIR);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const safe = safeName(name);
	const dot = safe.lastIndexOf(".");
	const stem = dot > 0 ? safe.slice(0, dot) : safe;
	const ext = dot > 0 ? safe.slice(dot).slice(0, 12) : "";
	let target = join(dir, stem + ext);
	if (existsSync(target)) target = join(dir, `${stem}-${randomBytes(3).toString("hex")}${ext}`);
	writeFileSync(target, bytes, { flag: "wx" });
	return target;
}

const stamp = () => new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");

/** Replace every Windows path in the text with the remote copy, uploading each. Returns the new text and what landed. */
/** WSL fast path: pi on the same laptop sees the Windows drive at /mnt/<x> — no tunnel needed. */
export function wslMapped(win: string): string | undefined {
	const m = /^([A-Za-z]):[\\/](.*)$/.exec(win);
	if (!m) return undefined;
	const cand = `/mnt/${m[1].toLowerCase()}/${m[2].replace(/[\\/]+/g, "/")}`;
	return existsSync(cand) ? cand : undefined;
}

export async function uploadPaths(cwd: string, text: string): Promise<{ text: string; uploaded: string[]; missed: string[] }> {
	let out = text;
	const uploaded: string[] = [];
	const missed: string[] = [];
	let tunnel: boolean | undefined;
	for (const m of [...text.matchAll(WIN_PATH)]) {
		const win = m[1] || m[2] || m[3] || "";
		if (!win) continue;
		const quoted = m[1] !== undefined || m[2] !== undefined;
		const wrap = (p: string) => (quoted || /[\s()]/.test(p) ? `"${p}"` : p);
		const mapped = wslMapped(win);
		if (mapped) {
			out = out.replace(m[0], wrap(mapped));
			uploaded.push(mapped);
			continue;
		}
		if (tunnel === undefined) tunnel = (await helper("PING", 2000)) !== undefined;
		if (!tunnel) {
			missed.push(`${win} (no agent tunnel from your computer)`);
			continue;
		}
		const bytes = await helper(`FILE ${win}`, 30000);
		if (bytes === undefined || !bytes.length) {
			missed.push(`${win} (${helperErr || "unreachable"})`);
			continue;
		}
		const remote = saveDropped(cwd, basename(win.replace(/\\/g, "/")), bytes);
		out = out.replace(m[0], wrap(remote));
		uploaded.push(remote);
	}
	return { text: out, uploaded, missed };
}

export default function (pi: ExtensionAPI) {
	if (!isRemoteHeadless() && !inWsl()) return;

	const fetchClipboardImage = async (ctx: { cwd: string }): Promise<string | undefined> => {
		const img = await helper("PNG", 8000);
		if (!img || !img.length) return undefined;
		return saveDropped(ctx.cwd, `clipboard-${stamp()}.png`, img);
	};

	try {
		pi.registerShortcut("ctrl+v", {
			description: "Paste a clipboard image from your computer",
			handler: async (ctx) => {
				const target = await fetchClipboardImage(ctx);
				if (!target) ctx.ui.notify("clipdrop: no clipboard image reached your computer's helper (copy an image; is it running, is RemoteForward up?)", "warning");
				else ctx.ui.pasteToEditor(`${target} `);
			},
		});
	} catch {
		// The built-in binding won; /clip still works.
	}

	pi.on("input", async (event, ctx) => {
		if (event.source !== "interactive" || ![...event.text.matchAll(WIN_PATH)].length) return { action: "continue" as const };
		const { text, uploaded, missed } = await uploadPaths(ctx.cwd, event.text);
		if (!uploaded.length) {
			if (missed.length) ctx.ui.notify(`clipdrop: could not fetch ${missed.join(", ")}`, "warning");
			return { action: "continue" as const };
		}
		ctx.ui.notify(`clipdrop: ${uploaded.length} file(s) uploaded to ${DROP_DIR}/`, "info");
		return { action: "transform" as const, text };
	});

	pi.registerCommand("clip", {
		description: "Upload a clipboard image, or a path from your computer (`/clip E:\\x.zip`), into .pi-drop/. Sub: who",
		handler: async (args, ctx) => {
			if (args.trim() === "who") {
				const who = await helper("WHO", 3000);
				return ctx.ui.notify(who ? `clipdrop tunnel serves: ${who.toString().trim()}` : `clipdrop: no agent tunnel (${helperErr || "unreachable"})`, who ? "info" : "warning");
			}
			if ((await helper("PING", 1500)) === undefined) return ctx.ui.notify("clipdrop: no tunnel — run helper/clipdrop-win.ps1 on your laptop and add `RemoteForward 127.0.0.1:7799 127.0.0.1:7798` to its ssh config", "warning");
			const arg = args.trim();
			if (!arg) {
				const target = await fetchClipboardImage(ctx);
				return target ? ctx.ui.pasteToEditor(`${target} `) : ctx.ui.notify("clipdrop: clipboard holds no image", "warning");
			}
			const { uploaded, missed } = await uploadPaths(ctx.cwd, arg);
			if (missed.length) ctx.ui.notify(`clipdrop: could not fetch ${missed.join(", ")}`, "error");
			if (uploaded.length) ctx.ui.pasteToEditor(`${uploaded.join(" ")} `);
		},
	});
}
