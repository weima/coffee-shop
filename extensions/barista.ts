// The Pi-facing Barista bridge. It starts the foreground Go host on demand,
// sends explicit dispatch/cancel/reply requests, keeps live progress in the
// footer UI, and wakes the Barista on needs_input_alert and terminal outcomes.

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	BaristaTracker,
	validateId,
	validateReplyMessage,
	type HostEvent,
} from "./barista_state.ts";

const execFileAsync = promisify(execFile);

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CS_BIN = join(ROOT, "coffee-shop");
const STATUS_KEY = "coffee-shop";
const MAX_LINE_BYTES = 1 << 20;
const HOST_READY_TIMEOUT_MS = 60_000;
const DISPATCH_TIMEOUT_MS = 30_000;
const CLI_TIMEOUT_MS = 10_000;

interface PendingDispatch {
	resolve: () => void;
	reject: (error: Error) => void;
}

const ShotSchema = Type.Object({
	id: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$" }),
	prompt: Type.String({ minLength: 1 }),
	model: Type.Optional(Type.String({ maxLength: 80 })),
	kind: Type.Optional(Type.Union([Type.Literal("execute"), Type.Literal("research")])),
	taste: Type.Optional(Type.String()),
	taste_retries: Type.Optional(Type.Integer({ minimum: 0, maximum: 2 })),
	message: Type.Optional(Type.String({ maxLength: 200 })),
	codemode: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

const DispatchSchema = Type.Object({
	repo: Type.String({ minLength: 1 }),
	shots: Type.Array(ShotSchema, { minItems: 1 }),
}, { additionalProperties: false });

const StatusSchema = Type.Object({
	request_id: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
}, { additionalProperties: false });

const ReplySchema = Type.Object({
	request_id: Type.String({ minLength: 1, maxLength: 64 }),
	shot_id: Type.String({ minLength: 1, maxLength: 64 }),
	message: Type.String({ minLength: 1, maxLength: 4096 }),
}, { additionalProperties: false });

const CancelSchema = Type.Object({
	request_id: Type.String({ minLength: 1, maxLength: 64 }),
	shot_id: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
}, { additionalProperties: false });

const TraySchema = Type.Object({
	request_id: Type.String({ minLength: 1, maxLength: 64 }),
}, { additionalProperties: false });

export default function coffeeShopBarista(pi: ExtensionAPI): void {
	let context: ExtensionContext | undefined;
	let child: ChildProcess | undefined;
	let ready: Promise<void> | undefined;
	let readyResolve: (() => void) | undefined;
	let readyReject: ((error: Error) => void) | undefined;
	let hostReady = false;
	const pending = new Map<string, PendingDispatch>();
	const tracker = new BaristaTracker();

	function notify(message: string, type: "info" | "warning" | "error" = "info"): void {
		if (context?.hasUI) context.ui.notify(`[coffee-shop] ${message}`, type);
	}

	function setFooter(text: string | undefined): void {
		if (context?.hasUI) context.ui.setStatus(STATUS_KEY, text);
	}

	async function readTray(requestId: string): Promise<string | undefined> {
		if (!existsSync(CS_BIN)) return undefined;
		try {
			const { stdout } = await execFileAsync(CS_BIN, ["tray", requestId], { cwd: ROOT, timeout: CLI_TIMEOUT_MS });
			const trimmed = stdout.trim();
			return trimmed || undefined;
		} catch {
			return undefined;
		}
	}

	function wakeBarista(content: string, details: Record<string, unknown>, trayRequestId?: string): void {
		const send = (finalContent: string) => {
			try {
				pi.sendMessage(
					{ customType: "coffee-shop", content: finalContent, display: true, details },
					{ triggerTurn: true, deliverAs: "followUp" },
				);
			} catch (error) {
				notify(`could not wake Barista: ${asError(error).message}`, "warning");
			}
		};
		if (!trayRequestId) {
			send(content);
			return;
		}
		void readTray(trayRequestId).then((tray) => {
			send(tray ? `${content}\n\n${tray}` : content);
		});
	}

	function writeLine(message: unknown): void {
		if (!child?.stdin?.writable) throw new Error("Coffee Shop host is not accepting requests");
		child.stdin.write(`${JSON.stringify(message)}\n`);
	}

	function handleLine(line: string): void {
		let event: HostEvent;
		try {
			event = JSON.parse(line) as HostEvent;
		} catch {
			if (hostReady) notify("ignored an invalid host event", "warning");
			return;
		}

		if (event.type === "ready") {
			hostReady = true;
			readyResolve?.();
			readyResolve = undefined;
			readyReject = undefined;
			return;
		}

		const requestId = event.request_id ?? "";
		if (event.type === "dispatch_accepted") {
			pending.get(requestId)?.resolve();
			return;
		}
		if (event.type === "error" && requestId) {
			pending.get(requestId)?.reject(new Error(event.reason ?? "host rejected the dispatch"));
			notify(`${requestId}: ${event.reason ?? "host error"}`, "error");
			return;
		}

		const reaction = tracker.handleEvent(event);
		if (reaction.updateFooter) setFooter(reaction.footer);
		if (reaction.notify) notify(reaction.notify.message, reaction.notify.severity);
		if (reaction.wake) wakeBarista(reaction.wake.content, reaction.wake.details, reaction.wake.allFinished ? reaction.wake.requestId : undefined);
	}

	function ensureHost(): Promise<void> {
		if (child && ready) return ready;
		ready = new Promise<void>((resolve, reject) => {
			readyResolve = resolve;
			readyReject = reject;
		});
		void ready.catch(() => {});

		try {
			const running = spawn("just", ["host-go"], {
				cwd: ROOT,
				stdio: ["pipe", "pipe", "pipe"],
				detached: process.platform !== "win32",
			});
			child = running;
			const lines = createInterface({ input: running.stdout! });
			lines.on("line", handleLine);
			running.stderr?.on("data", (chunk: Buffer) => process.stderr.write(chunk));
			running.once("error", (error) => {
				readyReject?.(error);
				readyReject = undefined;
				readyResolve = undefined;
				notify(`could not start the host: ${error.message}`, "error");
			});
			running.once("exit", (code, signal) => {
				const error = new Error(`Coffee Shop host exited (${signal ?? code})`);
				readyReject?.(error);
				readyReject = undefined;
				readyResolve = undefined;
				for (const request of pending.values()) request.reject(error);
				pending.clear();
				if (child === running) {
					child = undefined;
					ready = undefined;
					hostReady = false;
				}
				setFooter(undefined);
			});
		} catch (error) {
			readyReject?.(asError(error));
			readyReject = undefined;
			readyResolve = undefined;
		}

		return withTimeout(ready, HOST_READY_TIMEOUT_MS, "Coffee Shop host did not become ready").catch(async (error: unknown) => {
			await stopHost();
			throw error;
		});
	}

	async function stopHost(): Promise<void> {
		const running = child;
		if (!running) return;
		const closed = running.exitCode !== null || running.signalCode !== null
			? Promise.resolve()
			: new Promise<void>((resolve) => running.once("close", () => resolve()));
		try {
			writeLine({ type: "shutdown", request_id: "barista-shutdown" });
			await withTimeout(closed, 2_000, "host shutdown timed out");
		} catch {
			try {
				if (running.pid && process.platform !== "win32") process.kill(-running.pid, "SIGTERM");
				else running.kill("SIGTERM");
			} catch {
				// The child may have exited between the timeout and the signal.
			}
			try {
				await withTimeout(closed, 1_000, "host did not stop after SIGTERM");
			} catch {
				try {
					if (running.pid && process.platform !== "win32") process.kill(-running.pid, "SIGKILL");
					else running.kill("SIGKILL");
				} catch {
					// The child may have exited between the timeout and the signal.
				}
			}
		}
		if (child === running) child = undefined;
		ready = undefined;
		hostReady = false;
		setFooter(undefined);
	}

	pi.on("session_start", (_event, ctx) => { context = ctx; });
	pi.on("session_shutdown", async () => { await stopHost(); });

	pi.registerTool({
		name: "coffee_shop_dispatch",
		label: "Dispatch Coffee Shop Shots",
		description: "Send an explicit, user-approved recipe to the Coffee Shop host. The Barista plans the Shots; Coffee Shop runs them in isolated worktrees and wakes the Barista when a Shot needs input or finishes.",
		parameters: DispatchSchema,
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (!ctx.hasUI) return toolError("Dispatch requires an interactive Pi session so the user can approve the recipe.");
			if (!isAbsolute(params.repo)) return toolError("repo must be an absolute path");
			if (params.shots.some((shot) => shot.taste && ((shot.kind ?? "execute") !== "execute" || !shot.message?.trim()))) {
				return toolError("a Taste requires an execute Shot and a non-empty one-line message");
			}
			if (params.shots.some((shot) => (shot.taste_retries ?? 0) > 0 && !shot.taste)) {
				return toolError("taste_retries requires a Taste");
			}
			if (params.shots.some((shot) => shot.message && /[\r\n]/.test(shot.message))) {
				return toolError("Taste messages must be one line");
			}
			if (new Set(params.shots.map((shot) => shot.id)).size !== params.shots.length) {
				return toolError("Shot ids must be unique within a dispatch");
			}

			const summary = [
				`Repository: ${params.repo}`,
				...params.shots.map((shot) => {
					const preview = shot.prompt.replace(/\s+/g, " ").trim();
					const lines = [`${shot.id} (${shot.kind ?? "execute"})`, `  ${preview.slice(0, 300)}${preview.length > 300 ? "…" : ""}`];
					if (shot.taste) lines.push(`  Taste: ${shot.taste}`);
					return lines.join("\n");
				}),
				"No automatic merge or integration will occur.",
			].join("\n\n");
			if (!(await ctx.ui.confirm("Approve Coffee Shop dispatch?", summary))) {
				return { content: [{ type: "text", text: "Dispatch cancelled by the user." }], details: { cancelled: true } };
			}

			const requestId = `barista_${randomUUID().replaceAll("-", "")}`;
			const request = { type: "dispatch", request_id: requestId, repo: params.repo, recipe: { shots: params.shots } };
			const line = `${JSON.stringify(request)}\n`;
			if (Buffer.byteLength(line) > MAX_LINE_BYTES) return toolError("The dispatch exceeds the host's 1 MiB request limit.");
			if (signal?.aborted) return toolError("Dispatch cancelled before it was sent.");

			try {
				await ensureHost();
				if (signal?.aborted) return toolError("Dispatch cancelled before it was sent.");
				tracker.registerDispatch(requestId, params.repo, params.shots);
				setFooter(tracker.footerText());
				const accepted = new Promise<void>((resolve, reject) => pending.set(requestId, { resolve, reject }));
				const cancel = () => {
					try { writeLine({ type: "cancel", request_id: requestId }); } catch { /* host already exited */ }
					pending.get(requestId)?.reject(new Error("Dispatch cancelled."));
				};
				signal?.addEventListener("abort", cancel, { once: true });
				try {
					writeLine(request);
					await withTimeout(accepted, DISPATCH_TIMEOUT_MS, "host did not acknowledge the dispatch");
				} catch (error) {
					tracker.dispatches.delete(requestId);
					setFooter(tracker.footerText());
					throw error;
				} finally {
					signal?.removeEventListener("abort", cancel);
					pending.delete(requestId);
				}
				return {
					content: [{ type: "text", text: `Accepted ${params.shots.length} Shot(s) as ${requestId}. Live progress appears in the footer; I will be woken automatically when a Shot needs input or finishes.` }],
					details: { request_id: requestId, shots: params.shots.map((shot) => shot.id) },
				};
			} catch (error) {
				return toolError(asError(error).message);
			}
		},
	});

	pi.registerTool({
		name: "coffee_shop_status",
		label: "Coffee Shop Status",
		description: "Inspect tracked Coffee Shop dispatches and live Stations from the host.",
		parameters: StatusSchema,
		async execute(_toolCallId, params) {
			if (params.request_id) {
				const err = validateId(params.request_id, "request_id");
				if (err) return toolError(err);
			}
			const sections = [tracker.formatStatus(params.request_id)];
			if (existsSync(CS_BIN)) {
				const cliArgs = params.request_id ? ["status", params.request_id] : ["status", "--stations"];
				try {
					const { stdout } = await execFileAsync(CS_BIN, cliArgs, { cwd: ROOT, timeout: CLI_TIMEOUT_MS });
					const trimmed = stdout.trim();
					if (trimmed) sections.push(`Host CLI (${cliArgs.join(" ")}):\n${trimmed}`);
				} catch (error) {
					const stderr = (error as { stderr?: string }).stderr?.trim();
					if (stderr) sections.push(`Host CLI (${cliArgs.join(" ")}): ${stderr}`);
				}
			}
			return {
				content: [{ type: "text", text: sections.join("\n\n") }],
				details: { request_id: params.request_id ?? null, host_running: hostReady },
			};
		},
	});

	pi.registerTool({
		name: "coffee_shop_reply",
		label: "Reply to Coffee Shop Station",
		description: "Send a single-line answer to a waiting Coffee Shop Station.",
		parameters: ReplySchema,
		executionMode: "sequential",
		async execute(_toolCallId, params) {
			const reqErr = validateId(params.request_id, "request_id");
			if (reqErr) return toolError(reqErr);
			const shotErr = validateId(params.shot_id, "shot_id");
			if (shotErr) return toolError(shotErr);
			const msgErr = validateReplyMessage(params.message);
			if (msgErr) return toolError(msgErr);
			if (!existsSync(CS_BIN)) return toolError("Coffee Shop binary is not built yet; dispatch or run `just build` first.");

			try {
				await execFileAsync(CS_BIN, ["reply", params.request_id, params.shot_id, params.message.trim()], {
					cwd: ROOT,
					timeout: CLI_TIMEOUT_MS,
				});
				const shot = tracker.dispatches.get(params.request_id)?.shots.get(params.shot_id);
				if (shot && !shot.terminal) {
					shot.phase = "active";
					shot.question = undefined;
					setFooter(tracker.footerText());
				}
				return {
					content: [{ type: "text", text: `Sent reply to ${params.request_id}/${params.shot_id}.` }],
					details: { request_id: params.request_id, shot_id: params.shot_id },
				};
			} catch (error) {
				const errObj = error as { stderr?: string; stdout?: string; message?: string };
				const detail = errObj.stderr?.trim() || errObj.stdout?.trim() || errObj.message || "reply failed";
				return toolError(detail);
			}
		},
	});

	pi.registerTool({
		name: "coffee_shop_cancel",
		label: "Cancel Coffee Shop Shot",
		description: "Cancel one running Coffee Shop Shot or all running Shots in a Dispatch.",
		parameters: CancelSchema,
		executionMode: "sequential",
		async execute(_toolCallId, params) {
			const reqErr = validateId(params.request_id, "request_id");
			if (reqErr) return toolError(reqErr);
			if (params.shot_id) {
				const shotErr = validateId(params.shot_id, "shot_id");
				if (shotErr) return toolError(shotErr);
			}
			if (!child?.stdin?.writable) return toolError("No foreground Coffee Shop host is running in this session.");
			try {
				const payload: Record<string, string> = { type: "cancel", request_id: params.request_id };
				if (params.shot_id) payload.shot_id = params.shot_id;
				writeLine(payload);
				const target = params.shot_id ? `${params.request_id}/${params.shot_id}` : params.request_id;
				return {
					content: [{ type: "text", text: `Requested cancel for ${target}.` }],
					details: { request_id: params.request_id, shot_id: params.shot_id ?? null },
				};
			} catch (error) {
				return toolError(asError(error).message);
			}
		},
	});

	pi.registerTool({
		name: "coffee_shop_tray",
		label: "Coffee Shop Tray",
		description: "Render the durable Tray review packet (outcomes, commits, Taste proof, usage, peak RSS, and next PR/Blend/cleanup commands) for a request.",
		parameters: TraySchema,
		async execute(_toolCallId, params) {
			const err = validateId(params.request_id, "request_id");
			if (err) return toolError(err);
			const tray = await readTray(params.request_id);
			if (!tray) return toolError(`no durable Tray available for ${params.request_id}`);
			return {
				content: [{ type: "text", text: tray }],
				details: { request_id: params.request_id },
			};
		},
	});
}

function toolError(message: string) {
	return { content: [{ type: "text" as const, text: `Coffee Shop failed: ${message}` }], details: { error: message } };
}

function asError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
		promise.then(resolve, reject).finally(() => clearTimeout(timer));
	});
}
