package main

import "core:encoding/json"
import "core:fmt"
import "core:os"
import "core:strings"

Tray_Shot :: struct {
	id: string,
	phase: string,
	terminal: bool,
	commit: string,
	branch: string,
	taste: string,
	paths: string,
	usage: string,
	retries: int,
}

Tray_Metric :: struct {
	known: bool `json:"known"`,
	value: u64 `json:"value"`,
}

Tray_Resource :: struct {
	tree_peak: struct {
		rss: Tray_Metric `json:"rss"`,
		children: Tray_Metric `json:"children"`,
	} `json:"tree_peak"`,
	samples: int `json:"samples"`,
}

run_tray :: proc(request_id: string) -> int {
	defer free_all(context.temp_allocator)
	if !valid_shot_id(request_id) {
		write_error("request ID must be letters, digits, - or _, up to 64")
		return 2
	}
	state_root, err := default_state_root(context.temp_allocator)
	if err != "" {
		write_error(err)
		return 2
	}
	text, ok := format_tray(state_root, request_id, context.temp_allocator)
	if !ok {
		write_error(fmt.tprintf("no valid history for request %s", request_id))
		return 1
	}
	fmt.print(text)
	return 0
}

format_tray :: proc(state_root, request_id: string, allocator := context.allocator) -> (text: string, ok: bool) {
	if !valid_shot_id(request_id) { return "", false }
	run_dir := state_file_path(state_file_path(state_root, "host", allocator), request_id, allocator)
	history_path := state_file_path(run_dir, HOST_HISTORY_FILE_NAME, allocator)
	data, read_err := os.read_entire_file(history_path, allocator)
	if read_err != nil { return "", false }
	shots := make([dynamic]Tray_Shot, 0, 8, allocator)
	remaining := string(data)
	for line in strings.split_lines_iterator(&remaining) {
		trimmed := strings.trim_space(line)
		if trimmed == "" { continue }
		event: Host_Event
		if json.unmarshal_string(trimmed, &event, .JSON, allocator) != nil || event.request_id != request_id || (event.shot_id != "" && !valid_shot_id(event.shot_id)) {
			return "", false
		}
		if event.shot_id == "" { continue }
		index := -1
		for shot, i in shots { if shot.id == event.shot_id { index = i; break } }
		if index < 0 {
			append(&shots, Tray_Shot{id = event.shot_id, phase = "active"})
			index = len(shots)-1
		}
		shot := &shots[index]
		switch event.type {
		case "dispatch_queued":
			if !shot.terminal { shot.phase = "queued" }
		case "dispatch_dequeued":
			if !shot.terminal { shot.phase = "starting" }
		case "session_started":
			if !shot.terminal { shot.phase = "active" }
		case "session_failed":
			shot.phase, shot.terminal = "session_failed", true
		case "cancelled":
			if !shot.terminal { shot.phase = "cancelled" }
		case "stale_warning":
			if !shot.terminal { shot.phase = "stale" }
		case "station_update":
			if !shot.terminal { shot.phase = "active" }
		case "station_report":
			switch event.kind {
			case "taste_retry": shot.retries += 1
			case "usage": shot.usage = event.description
			case "pulled":
				shot.phase, shot.terminal = "pulled", true
				tray_pulled_details(shot, event.description)
			case "taste_passed", "taste_failed", "incomplete", "session_failed":
				shot.phase, shot.terminal = event.kind, true
			case "cancelled", "stale", "needs_input":
				if !shot.terminal { shot.phase = event.kind }
			case "turn_done", "agent_exited", "process_gone":
				if !shot.terminal { shot.phase = "active" }
			}
		}
	}
	if len(shots) == 0 { return "", false }
	lines := make([dynamic]string, 0, len(shots)*6+4, allocator)
	append(&lines, fmt.aprintf("Tray — %s", request_id, allocator = allocator), "")
	pulled := make([dynamic]string, 0, len(shots), allocator)
	for shot in shots {
		append(&lines, fmt.aprintf("## %s — %s", shot.id, shot.phase, allocator = allocator))
		if shot.commit != "" { append(&lines, fmt.aprintf("Commit: %s", shot.commit, allocator = allocator)) }
		if shot.branch != "" { append(&lines, fmt.aprintf("Branch: %s", shot.branch, allocator = allocator)) }
		if shot.taste != "" { append(&lines, fmt.aprintf("Taste: %s", shot.taste, allocator = allocator)) }
		if shot.paths != "" { append(&lines, fmt.aprintf("Changed paths: %s", shot.paths, allocator = allocator)) }
		if shot.retries > 0 { append(&lines, fmt.aprintf("Taste retries: %d", shot.retries, allocator = allocator)) }
		if shot.usage != "" { append(&lines, fmt.aprintf("Usage: %s", shot.usage, allocator = allocator)) }
		resource_path := state_file_path(state_file_path(run_dir, "workers", allocator), fmt.aprintf("%s.resource", shot.id, allocator = allocator), allocator)
		if resource_data, resource_err := os.read_entire_file(resource_path, allocator); resource_err == nil {
			resource: Tray_Resource
			if json.unmarshal(resource_data, &resource, .JSON, allocator) == nil {
				rss := "unknown"
				children := "unknown"
				if resource.tree_peak.rss.known { rss = fmt.aprintf("%.1f", f64(resource.tree_peak.rss.value)/1048576.0, allocator = allocator) }
				if resource.tree_peak.children.known { children = fmt.aprintf("%d", resource.tree_peak.children.value, allocator = allocator) }
				append(&lines, fmt.aprintf("Peak tree RSS: %s MiB; peak children: %s; samples: %d", rss, children, resource.samples, allocator = allocator))
			}
		}
		append(&lines, "")
		if shot.phase == "pulled" { append(&pulled, shot.id) }
	}
	append(&lines, "Next:")
	if len(pulled) == 1 {
		append(&lines, fmt.aprintf("coffee-shop pr %s %s", request_id, pulled[0]))
	} else if len(pulled) > 1 {
		append(&lines, fmt.aprintf("coffee-shop pr %s --blend --message \"Combine %d pulled Shots\"", request_id, len(pulled)))
	}
	append(&lines, fmt.aprintf("coffee-shop cleanup %s", request_id))
	return strings.join(lines[:], "\n", allocator), true
}

tray_pulled_details :: proc(shot: ^Tray_Shot, description: string) {
	remaining := description
	in_paths := false
	paths := make([dynamic]string, 0, 4, context.temp_allocator)
	for line in strings.split_lines_iterator(&remaining) {
		trimmed := strings.trim_space(line)
		if strings.has_prefix(trimmed, "Commit: ") { shot.commit = trimmed[len("Commit: "):] }
		if strings.has_prefix(trimmed, "Branch: ") { shot.branch = trimmed[len("Branch: "):] }
		if strings.has_prefix(trimmed, "Taste passed") { shot.taste = trimmed }
		if trimmed == "Changed paths:" { in_paths = true; continue }
		if in_paths && trimmed != "" && trimmed != "none" && trimmed != "unavailable" { append(&paths, trimmed) }
	}
	if len(paths) > 0 { shot.paths = strings.join(paths[:], ", ", context.temp_allocator) }
}
