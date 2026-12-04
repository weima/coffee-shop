package main

import "core:fmt"
import "core:os"
import "core:strings"
import "core:testing"

tray_test_root :: proc(t: ^testing.T, request_id: string, history: string) -> string {
	root, err := os.make_directory_temp("", "cs-tray-", context.allocator)
	if err != nil { testing.fail(t); return "" }
	dir := fmt.tprintf("%s/host/%s", root, request_id)
	if os.make_directory_all(dir) != nil || os.write_entire_file(fmt.tprintf("%s/history.ndjson", dir), history) != nil {
		os.remove_all(root)
		delete(root)
		testing.fail(t)
		return ""
	}
	return root
}

@(test)
test_tray_formats_pulled_and_failed_shots :: proc(t: ^testing.T) {
	root := tray_test_root(t, "req-1",
		`{"type":"station_report","request_id":"req-1","shot_id":"a","kind":"taste_retry","description":"Taste attempt 1 exited with code 1; retrying (1/1)"}`+"\n"+
		`{"type":"station_report","request_id":"req-1","shot_id":"a","kind":"usage","description":"input=100 output=20 cost=0.0010"}`+"\n"+
		`{"type":"station_report","request_id":"req-1","shot_id":"a","kind":"pulled","description":"Commit: abc1234\nBranch: cs-host-req-1-a\nTaste passed (exit 0, after 1 retry): just test\nChanged paths:\nsrc/a.odin"}`+"\n"+
		`{"type":"station_report","request_id":"req-1","shot_id":"b","kind":"taste_failed","description":"Taste failed"}`+"\n")
	defer os.remove_all(root)
	defer delete(root)

	workers_dir := fmt.tprintf("%s/host/req-1/workers", root)
	_ = os.make_directory_all(workers_dir)
	_ = os.write_entire_file(fmt.tprintf("%s/a.resource", workers_dir), `{"tree_peak":{"rss":{"known":true,"value":268435456},"children":{"known":true,"value":2}},"samples":5}`)

	text, ok := format_tray(root, "req-1", context.allocator)
	defer delete(text)
	testing.expect(t, ok)
	testing.expect(t, strings.contains(text, "## a — pulled"), text)
	testing.expect(t, strings.contains(text, "Commit: abc1234"), text)
	testing.expect(t, strings.contains(text, "Branch: cs-host-req-1-a"), text)
	testing.expect(t, strings.contains(text, "Changed paths: src/a.odin"), text)
	testing.expect(t, strings.contains(text, "Taste retries: 1"), text)
	testing.expect(t, strings.contains(text, "Usage: input=100 output=20 cost=0.0010"), text)
	testing.expect(t, strings.contains(text, "Peak tree RSS: 256.0 MiB; peak children: 2; samples: 5"), text)
	testing.expect(t, strings.contains(text, "## b — taste_failed"), text)
	testing.expect(t, strings.contains(text, "coffee-shop pr req-1 a"), text)
	testing.expect(t, strings.contains(text, "coffee-shop cleanup req-1"), text)
}

@(test)
test_tray_suggests_blend_for_multiple_pulls :: proc(t: ^testing.T) {
	root := tray_test_root(t, "req-2",
		`{"type":"station_report","request_id":"req-2","shot_id":"a","kind":"pulled","description":"Commit: abc1234"}`+"\n"+
		`{"type":"station_report","request_id":"req-2","shot_id":"b","kind":"pulled","description":"Commit: def5678"}`+"\n")
	defer os.remove_all(root)
	defer delete(root)
	text, ok := format_tray(root, "req-2", context.allocator)
	defer delete(text)
	testing.expect(t, ok)
	testing.expect(t, strings.contains(text, `coffee-shop pr req-2 --blend --message "Combine 2 pulled Shots"`), text)
}

@(test)
test_tray_shows_agent_exited_for_finished_cupping_shot :: proc(t: ^testing.T) {
	root := tray_test_root(t, "req-3",
		`{"type":"session_started","request_id":"req-3","shot_id":"cup"}`+"\n"+
		`{"type":"station_report","request_id":"req-3","shot_id":"cup","kind":"turn_done","description":"Review findings"}`+"\n"+
		`{"type":"station_report","request_id":"req-3","shot_id":"cup","kind":"agent_exited","description":"Agent exited"}`+"\n")
	defer os.remove_all(root)
	defer delete(root)
	text, ok := format_tray(root, "req-3", context.allocator)
	defer delete(text)
	testing.expect(t, ok)
	testing.expect(t, strings.contains(text, "## cup — agent_exited"), text)
}
