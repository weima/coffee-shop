// Offline unit tests for the Barista event tracker and tool validators.
// Run with `node --test extensions/barista_state_test.ts` or `bun test extensions/barista_state_test.ts`.

import assert from "node:assert";
import { test } from "node:test";
import { BaristaTracker, validateId, validateReplyMessage } from "./barista_state.ts";

test("station_update stays in footer UI without waking or notifying", () => {
	const tracker = new BaristaTracker();
	tracker.registerDispatch("req-1", "/repo", [{ id: "shot-a", taste: "just test" }]);

	const started = tracker.handleEvent({ type: "session_started", request_id: "req-1", shot_id: "shot-a" });
	assert.equal(started.wake, undefined);
	assert.ok(started.notify?.message.includes("Station started"));
	assert.equal(started.footer, "coffee-shop: 1 live (shot-a:active)");

	const update = tracker.handleEvent({
		type: "station_update",
		request_id: "req-1",
		shot_id: "shot-a",
		kind: "running",
		description: "last Station report 6s ago",
	});
	assert.equal(update.wake, undefined);
	assert.equal(update.notify, undefined);
	assert.equal(update.updateFooter, true);
	assert.equal(update.footer, "coffee-shop: 1 live (shot-a:active 6s ago)");
});

test("needs_input + needs_input_alert wakes Barista with question and reply hint", () => {
	const tracker = new BaristaTracker();
	tracker.registerDispatch("req-2", "/repo", [{ id: "ask", taste: "true" }]);

	const report = tracker.handleEvent({
		type: "station_report",
		request_id: "req-2",
		shot_id: "ask",
		kind: "needs_input",
		description: "Approve schema change?",
	});
	assert.equal(report.wake, undefined);
	assert.equal(report.footer, "coffee-shop: 1 live (ask:needs_input)");

	const alert = tracker.handleEvent({
		type: "needs_input_alert",
		request_id: "req-2",
		shot_id: "ask",
	});
	assert.ok(alert.wake);
	assert.ok(alert.wake.content.includes("Approve schema change?"));
	assert.ok(alert.wake.content.includes("coffee_shop_reply"));
	assert.equal(alert.notify?.severity, "warning");
});

test("pulled wakes Barista with usage and clears footer when all shots finish", () => {
	const tracker = new BaristaTracker();
	tracker.registerDispatch("req-3", "/repo", [
		{ id: "a", taste: "just test" },
		{ id: "b", taste: "just test" },
	]);
	tracker.handleEvent({ type: "session_started", request_id: "req-3", shot_id: "a" });
	tracker.handleEvent({ type: "session_started", request_id: "req-3", shot_id: "b" });
	tracker.handleEvent({
		type: "station_report",
		request_id: "req-3",
		shot_id: "a",
		kind: "usage",
		description: "input=100 output=50 cost=0.0010",
	});

	// agent_exited before Taste must not wake a Pull prematurely.
	const exited = tracker.handleEvent({
		type: "station_report",
		request_id: "req-3",
		shot_id: "a",
		kind: "agent_exited",
		description: "Agent exited",
	});
	assert.equal(exited.wake, undefined);

	const pulledA = tracker.handleEvent({
		type: "station_report",
		request_id: "req-3",
		shot_id: "a",
		kind: "pulled",
		description: "Commit: abc1234\nChanged paths:\nREADME.md",
	});
	assert.ok(pulledA.wake);
	assert.ok(pulledA.wake.content.includes("Commit: abc1234"));
	assert.ok(pulledA.wake.content.includes("Usage: input=100 output=50 cost=0.0010"));
	assert.ok(pulledA.wake.content.includes("1/2 Shots finished (1 still live)"));
	assert.equal(pulledA.wake.allFinished, false);
	assert.equal(pulledA.footer, "coffee-shop: 1 live (b:active)");

	const pulledB = tracker.handleEvent({
		type: "station_report",
		request_id: "req-3",
		shot_id: "b",
		kind: "taste_failed",
		description: "Taste exited with code 1",
	});
	assert.ok(pulledB.wake);
	assert.ok(pulledB.wake.content.includes("Outcome: taste_failed"));
	assert.ok(pulledB.wake.content.includes("all 2 Shots finished"));
	assert.equal(pulledB.wake.allFinished, true);
	assert.equal(pulledB.wake.requestId, "req-3");
	assert.equal(pulledB.footer, undefined);
});

test("research Shot wakes on agent_exited with last turn output", () => {
	const tracker = new BaristaTracker();
	tracker.registerDispatch("req-4", "/repo", [{ id: "cup", kind: "research" }]);
	tracker.handleEvent({ type: "session_started", request_id: "req-4", shot_id: "cup" });
	tracker.handleEvent({
		type: "station_report",
		request_id: "req-4",
		shot_id: "cup",
		kind: "turn_done",
		description: "Found 2 callers in src/seam.odin",
	});
	const done = tracker.handleEvent({
		type: "station_report",
		request_id: "req-4",
		shot_id: "cup",
		kind: "agent_exited",
		description: "Agent exited",
	});
	assert.ok(done.wake);
	assert.ok(done.wake.content.includes("Found 2 callers in src/seam.odin"));
	assert.equal(done.footer, undefined);
});

test("stale_warning is preserved across station_update and cancelled clears live shot", () => {
	const tracker = new BaristaTracker();
	tracker.registerDispatch("req-5", "/repo", [{ id: "slow", taste: "true" }]);
	tracker.handleEvent({ type: "session_started", request_id: "req-5", shot_id: "slow" });
	tracker.handleEvent({ type: "stale_warning", request_id: "req-5", shot_id: "slow", reason: "10m quiet" });
	const upd = tracker.handleEvent({
		type: "station_update",
		request_id: "req-5",
		shot_id: "slow",
		kind: "running",
		description: "last Station report 10m3s ago",
	});
	assert.equal(upd.footer, "coffee-shop: 1 live (slow:stale 10m3s ago)");

	const cancel = tracker.handleEvent({ type: "cancelled", request_id: "req-5", shot_id: "slow" });
	assert.equal(cancel.footer, undefined);
	assert.ok(tracker.formatStatus("req-5").includes("slow [execute]: cancelled"));
});

test("id and reply message validation enforces single-line safe bounds", () => {
	assert.equal(validateId("barista_abc123-0", "request_id"), undefined);
	assert.ok(validateId("../bad", "request_id"));
	assert.equal(validateReplyMessage("yes"), undefined);
	assert.ok(validateReplyMessage("   "));
	assert.ok(validateReplyMessage("line1\nline2"));
});
