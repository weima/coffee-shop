// Pure state and event routing for the Pi Barista extension.
// Keeps host-event tracking, wake-up formatting, and footer status free of Pi runtime imports
// so they can be verified directly with `node --test` or `bun test`.

export interface HostEvent {
	type?: string;
	request_id?: string;
	shot_id?: string;
	pane_id?: string;
	kind?: string;
	description?: string;
	reason?: string;
	at?: string;
}

export interface TrackedShot {
	requestId: string;
	shotId: string;
	kind: "execute" | "research";
	hasTaste: boolean;
	phase: string;
	terminal: boolean;
	lastReportAge?: string;
	question?: string;
	lastTurn?: string;
	usage?: string;
	outcome?: string;
	description?: string;
}

export interface TrackedDispatch {
	requestId: string;
	repo: string;
	shots: Map<string, TrackedShot>;
}

export interface WakeMessage {
	content: string;
	details: Record<string, unknown>;
	requestId?: string;
	allFinished?: boolean;
}

export interface EventReaction {
	notify?: { message: string; severity: "info" | "warning" | "error" };
	wake?: WakeMessage;
	footer?: string; // undefined means clear footer status; omitted means unchanged
	updateFooter: boolean;
}

const ALWAYS_TERMINAL_REPORTS = new Set(["pulled", "taste_passed", "taste_failed", "incomplete", "session_failed"]);

export class BaristaTracker {
	readonly dispatches = new Map<string, TrackedDispatch>();

	registerDispatch(
		requestId: string,
		repo: string,
		shots: ReadonlyArray<{ id: string; kind?: "execute" | "research"; taste?: string }>,
	): void {
		const map = new Map<string, TrackedShot>();
		for (const shot of shots) {
			map.set(shot.id, {
				requestId,
				shotId: shot.id,
				kind: shot.kind ?? "execute",
				hasTaste: Boolean(shot.taste?.trim()),
				phase: "queued",
				terminal: false,
			});
		}
		this.dispatches.set(requestId, { requestId, repo, shots: map });
	}

	private ensureShot(requestId: string, shotId: string): TrackedShot {
		let dispatch = this.dispatches.get(requestId);
		if (!dispatch) {
			dispatch = { requestId, repo: "", shots: new Map() };
			this.dispatches.set(requestId, dispatch);
		}
		let shot = dispatch.shots.get(shotId);
		if (!shot) {
			shot = {
				requestId,
				shotId,
				kind: "execute",
				hasTaste: false,
				phase: "active",
				terminal: false,
			};
			dispatch.shots.set(shotId, shot);
		}
		return shot;
	}

	private isTerminalReport(shot: TrackedShot, kind: string): boolean {
		if (ALWAYS_TERMINAL_REPORTS.has(kind)) return true;
		if (kind === "agent_exited" && shot.kind === "research") return true;
		return false;
	}

	footerText(): string | undefined {
		const live: TrackedShot[] = [];
		for (const dispatch of this.dispatches.values()) {
			for (const shot of dispatch.shots.values()) {
				if (!shot.terminal) live.push(shot);
			}
		}
		if (live.length === 0) return undefined;
		const parts = live.slice(0, 4).map((shot) => {
			const age = shot.lastReportAge ? ` ${shot.lastReportAge}` : "";
			return `${shot.shotId}:${shot.phase}${age}`;
		});
		const suffix = live.length > 4 ? ` +${live.length - 4}` : "";
		return `coffee-shop: ${live.length} live (${parts.join(", ")}${suffix})`;
	}

	formatStatus(requestId?: string): string {
		const selected = requestId
			? [this.dispatches.get(requestId)].filter((d): d is TrackedDispatch => Boolean(d))
			: [...this.dispatches.values()];
		if (selected.length === 0) {
			return requestId ? `No tracked Coffee Shop dispatch for ${requestId}.` : "No Coffee Shop dispatches tracked in this session.";
		}
		const lines: string[] = [];
		for (const dispatch of selected) {
			lines.push(`Request ${dispatch.requestId}${dispatch.repo ? ` (${dispatch.repo})` : ""}:`);
			for (const shot of dispatch.shots.values()) {
				const age = !shot.terminal && shot.lastReportAge ? ` (${shot.lastReportAge})` : "";
				const detail = shot.terminal
					? (shot.outcome ?? shot.phase)
					: `${shot.phase}${age}`;
				const extra = shot.question && shot.phase === "needs_input"
					? ` — question: ${shot.question}`
					: shot.usage && shot.terminal
						? ` — ${shot.usage}`
						: "";
				lines.push(`  - ${shot.shotId} [${shot.kind}]: ${detail}${extra}`);
			}
		}
		return lines.join("\n");
	}

	private isDispatchFinished(requestId: string): boolean {
		const dispatch = this.dispatches.get(requestId);
		if (!dispatch || dispatch.shots.size === 0) return false;
		for (const shot of dispatch.shots.values()) {
			if (!shot.terminal) return false;
		}
		return true;
	}

	private dispatchProgressLine(requestId: string): string {
		const dispatch = this.dispatches.get(requestId);
		if (!dispatch || dispatch.shots.size <= 1) return "";
		let done = 0;
		for (const shot of dispatch.shots.values()) {
			if (shot.terminal) done++;
		}
		const total = dispatch.shots.size;
		const remaining = total - done;
		return remaining === 0
			? `Dispatch ${requestId}: all ${total} Shots finished.`
			: `Dispatch ${requestId}: ${done}/${total} Shots finished (${remaining} still live).`;
	}

	handleEvent(event: HostEvent): EventReaction {
		const requestId = event.request_id ?? "";
		const shotId = event.shot_id ?? "";

		if (event.type === "dispatch_queued" && requestId && shotId) {
			const shot = this.ensureShot(requestId, shotId);
			if (!shot.terminal) shot.phase = "queued";
			return { updateFooter: true, footer: this.footerText() };
		}

		if (event.type === "dispatch_dequeued" && requestId && shotId) {
			const shot = this.ensureShot(requestId, shotId);
			if (!shot.terminal) shot.phase = "starting";
			return { updateFooter: true, footer: this.footerText() };
		}

		if (event.type === "session_started" && requestId && shotId) {
			const shot = this.ensureShot(requestId, shotId);
			shot.phase = "active";
			shot.terminal = false;
			return {
				notify: { message: `${requestId}/${shotId}: Station started`, severity: "info" },
				updateFooter: true,
				footer: this.footerText(),
			};
		}

		if (event.type === "station_update" && requestId && shotId) {
			const shot = this.ensureShot(requestId, shotId);
			if (!shot.terminal) {
				if (shot.phase !== "stale" && shot.phase !== "cancelling") {
					shot.phase = event.kind === "running" ? "active" : (event.kind ?? "active");
				}
				const ageMatch = event.description?.match(/last Station report (.+)/);
				shot.lastReportAge = ageMatch ? ageMatch[1] : event.description;
			}
			// Heartbeats stay in the footer UI only — never toast spam, never LLM wake.
			return { updateFooter: true, footer: this.footerText() };
		}

		if (event.type === "stale_warning" && requestId && shotId) {
			const shot = this.ensureShot(requestId, shotId);
			if (!shot.terminal) shot.phase = "stale";
			return {
				notify: { message: `${requestId}/${shotId}: ${event.reason ?? "stale"}`, severity: "warning" },
				updateFooter: true,
				footer: this.footerText(),
			};
		}

		if (event.type === "warning") {
			return {
				notify: { message: `${requestId}/${shotId}: ${event.reason ?? "warning"}`, severity: "warning" },
				updateFooter: false,
			};
		}

		if (event.type === "needs_input_alert" && requestId && shotId) {
			const shot = this.ensureShot(requestId, shotId);
			shot.phase = "needs_input";
			const question = shot.question ?? "Station is waiting for input";
			return {
				notify: {
					message: `${requestId}/${shotId}: needs input — ${question}`,
					severity: "warning",
				},
				wake: {
					content: [
						`Coffee Shop Station needs input: ${requestId}/${shotId}`,
						`Question: ${question}`,
						`Answer with tool coffee_shop_reply({ request_id: "${requestId}", shot_id: "${shotId}", message: "<answer>" }) after confirming with the user if needed.`,
					].join("\n"),
					details: { event: "needs_input_alert", request_id: requestId, shot_id: shotId, question },
				},
				updateFooter: true,
				footer: this.footerText(),
			};
		}

		if (event.type === "cancelled" && requestId) {
			const dispatch = this.dispatches.get(requestId);
			if (shotId) {
				const shot = this.ensureShot(requestId, shotId);
				shot.phase = "cancelled";
				shot.terminal = true;
				shot.outcome = "cancelled";
				shot.description = event.reason;
			} else if (dispatch) {
				for (const shot of dispatch.shots.values()) {
					if (!shot.terminal) {
						shot.phase = "cancelled";
						shot.terminal = true;
						shot.outcome = "cancelled";
						shot.description = event.reason;
					}
				}
			}
			const target = shotId ? `${requestId}/${shotId}` : requestId;
			return {
				notify: {
					message: `${target}: cancelled${event.reason ? ` — ${event.reason}` : ""}`,
					severity: "warning",
				},
				updateFooter: true,
				footer: this.footerText(),
			};
		}

		if (event.type === "session_failed" && requestId && shotId) {
			const shot = this.ensureShot(requestId, shotId);
			const alreadyTerminal = shot.terminal;
			shot.phase = "session_failed";
			shot.terminal = true;
			shot.outcome = "session_failed";
			shot.description = event.reason ?? "unknown reason";
			const progress = this.dispatchProgressLine(requestId);
			return {
				notify: {
					message: `${requestId}/${shotId}: could not start — ${shot.description}`,
					severity: "error",
				},
				wake: alreadyTerminal ? undefined : {
					content: [
						`Coffee Shop Shot failed to start: ${requestId}/${shotId}`,
						`Outcome: session_failed`,
						`Reason: ${shot.description}`,
						...(progress ? [progress] : []),
					].join("\n"),
					details: { event: "session_failed", request_id: requestId, shot_id: shotId, reason: shot.description },
					requestId,
					allFinished: this.isDispatchFinished(requestId),
				},
				updateFooter: true,
				footer: this.footerText(),
			};
		}

		if (event.type === "station_report" && requestId && shotId) {
			const kind = event.kind ?? "report";
			const shot = this.ensureShot(requestId, shotId);
			if (kind === "usage") {
				shot.usage = event.description;
				return { updateFooter: false };
			}
			if (kind === "needs_input") {
				shot.phase = "needs_input";
				shot.question = event.description;
				return { updateFooter: true, footer: this.footerText() };
			}
			if (kind === "turn_done") {
				shot.lastTurn = event.description;
				if (!shot.terminal) shot.phase = "active";
				return { updateFooter: false };
			}
			if (this.isTerminalReport(shot, kind)) {
				const alreadyTerminal = shot.terminal;
				shot.terminal = true;
				shot.phase = kind;
				shot.outcome = kind;
				shot.description = event.description;
				const severity = kind === "taste_failed" || kind === "incomplete" || kind === "session_failed" ? "warning" : "info";
				const progress = this.dispatchProgressLine(requestId);
				const lines = [
					`Coffee Shop Shot finished: ${requestId}/${shotId}`,
					`Outcome: ${kind}`,
				];
				if (event.description) lines.push(event.description);
				if (shot.kind === "research" && kind === "agent_exited" && shot.lastTurn) {
					lines.push(`Result:\n${shot.lastTurn}`);
				}
				if (shot.usage) lines.push(`Usage: ${shot.usage}`);
				if (progress) lines.push(progress);
				return {
					notify: {
						message: `${requestId}/${shotId}: ${kind} (finished)${event.description ? ` — ${event.description.split("\n")[0]}` : ""}`,
						severity,
					},
					wake: alreadyTerminal ? undefined : {
						content: lines.join("\n"),
						details: {
							event: "station_report",
							request_id: requestId,
							shot_id: shotId,
							kind,
							description: event.description,
							usage: shot.usage,
						},
						requestId,
						allFinished: this.isDispatchFinished(requestId),
					},
					updateFooter: true,
					footer: this.footerText(),
				};
			}
			// Non-terminal report (e.g. agent_exited before Taste runs on a Pull)
			return { updateFooter: false };
		}

		return { updateFooter: false };
	}
}

export function validateId(value: string, label: string): string | undefined {
	if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value)) {
		return `${label} must be 1 to 64 characters starting with a letter or digit (letters, digits, -, _)`;
	}
	return undefined;
}

export function validateReplyMessage(message: string): string | undefined {
	const trimmed = message.trim();
	if (!trimmed) return "reply message must not be empty";
	if (/[\r\n]/.test(message)) return "reply message must be a single line";
	if (Buffer.byteLength(trimmed, "utf8") > 4096) return "reply message exceeds 4096 bytes";
	return undefined;
}
